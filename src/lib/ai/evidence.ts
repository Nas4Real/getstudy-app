import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@backend/database.types';
import { requireVerifiedSession } from '../auth/session-assurance.ts';
import { readRunRequest, RequestError, requireEmptyBody } from './request.ts';
import { projectFixtureTurn } from './fixture-turn.ts';
import { classifyTutorRequest } from './tutor-context.ts';
import { AccountReadError, projectAccountSnapshot, renderAccountReceipt, validateScheduleWindow } from './account-reads.ts';
import { pdfResponse } from './pdf.ts';
import { eventCursor, isNonTerminalRunState, runStream } from './events.ts';

export type Operation = { kind: 'run' } | { kind: 'tutor' } | {kind:'account-read'; resource:string} | { kind: 'source' | 'snapshot' | 'cancel' | 'events'; id: string }
  | { kind: 'account-export' }
  | { kind: 'indexing'; id: string; key: string; action: string }
  | { kind: 'upload'; id: string; action: string }
  | { kind: 'export'; id: string; version: string }
  | { kind: 'file'; id: string; version: string };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function reply(status: number, body: Json, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...headers, 'Cache-Control': 'private, no-store' } });
}
const missing = () => reply(404, { error: 'not_found' });
const timeout = () => reply(504, { error: 'timeout' });
const unavailable = () => reply(503, { error: 'temporarily_unavailable' });

function download(data: Json, name: 'account' | 'document') {
  if (data === null) return missing();
  if (!data || typeof data !== 'object' || Array.isArray(data)) return unavailable();
  if (data.error === 'record_too_large') return reply(413,{error:data.error});
  if ('error' in data) return project(data);
  if (data.format !== 'getstudy-' + name + '-v1') return unavailable();
  return reply(200,data,{
    'Content-Disposition':'attachment; filename="getstudy-' + name + '.json"',
    'X-Content-Type-Options':'nosniff',
  });
}

function project(data: Json, submission = false) {
  if (data === null) return missing();
  if (!data || typeof data !== 'object' || Array.isArray(data)) return unavailable();
  if (!('error' in data)) {
    const pending = submission && typeof data.state === 'string' && isNonTerminalRunState(data.state);
    return reply(pending ? 202 : 200, data);
  }
  switch (data.error) {
    case 'invalid_request': return reply(400, {error: data.error});
    case 'timeout': return timeout();
    case 'conflict': return reply(409, {error: data.error});
    case 'capacity': return reply(429, {error: data.error});
    case 'rate_limited': {
      const seconds = data.retryAfter;
      if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1) return unavailable();
      return reply(429, {error: data.error, retryAfter: seconds}, {'Retry-After': String(seconds)});
    }
    default: return unavailable();
  }
}

// A loopback-only prototype. Never infer the allowed browser origin from a proxy header.
export async function handleEvidence(
  request: Request, action: Operation,
  getClient: (signal: AbortSignal) => Promise<SupabaseClient<Database>>,
) {
  const origin = process.env.GETSTUDY_AI_FIXTURE_ORIGIN;
  if (!origin || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) ||
      process.env.NEXT_PUBLIC_SUPABASE_URL !== 'http://127.0.0.1:55421' || process.env.VERCEL ||
      request.headers.get('host') !== new URL(origin).host) return missing();
  const caller = request.headers.get('origin');
  if ((request.method === 'POST' || caller !== null) && caller !== origin) {
    return reply(403, {error:'invalid_origin'});
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site') return reply(403, {error:'invalid_origin'});

  const start = performance.now();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(action.kind === 'events' ? 20000 : 3000)]);
  try {
    const client = await getClient(signal);
    const session = await requireVerifiedSession(client, { signal });
    if (signal.aborted || (!session.ok && session.reason === 'aborted')) return timeout();
    if (!session.ok && session.reason === 'unavailable') return unavailable();
    if (!session.ok) {
      return session.reason === 'mfa_aal2_required'
        ? reply(403, { error: 'mfa_aal2_required' })
        : reply(401, { error: 'sign_in_required' });
    }
    if (action.kind === 'account-read') {
      if (!['tasks','schedule'].includes(action.resource)) return missing();
      await requireEmptyBody(request,signal);
      const from = request.headers.get('x-getstudy-from');
      const to = request.headers.get('x-getstudy-to');
      if (new URL(request.url).search || (action.resource === 'tasks' && (from !== null || to !== null))) {
        return reply(400,{error:'invalid_request'});
      }
      let window;
      if (action.resource === 'schedule') {
        try {
          window = validateScheduleWindow(from ?? '',to ?? '');
        } catch (error) {
          if (error instanceof AccountReadError) return reply(400,{error:'invalid_request'});
          throw error;
        }
      }
      const {data:raw} = await client.rpc('course_ai_fixture_read',{
        p_kind:action.resource, ...(window && {p_from:window.fromIso,p_to:window.toIso}),
      }).abortSignal(signal).throwOnError();
      if (signal.aborted) return timeout();
      if (raw === null) return missing();
      const snapshot = projectAccountSnapshot(raw);
      if (snapshot.kind !== action.resource) return unavailable();
      return Response.json({...snapshot,receipt:renderAccountReceipt(snapshot)}, {
        headers:{'Cache-Control':'private, no-store'},
      });
    }
    // Fixture-only loopback student owner export (see docs/ARCHITECTURE.md "Account Export Specification").
    // Kept strictly gated by GETSTUDY_AI_FIXTURE_ORIGIN, local Supabase URL, !VERCEL, and active auth session.
    if (action.kind === 'account-export') {
      await requireEmptyBody(request,signal);
      if (signal.aborted) return timeout();
      const after = request.headers.get('x-getstudy-after');
      if (new URL(request.url).search || (after !== null && (!after || after.length > 96))) {
        return reply(400,{error:'invalid_request'});
      }
      const result = await client.rpc('course_ai_account_export',{p_after:after}).abortSignal(signal).throwOnError();
      return signal.aborted ? timeout() : download(result.data,'account');
    }
    if (action.kind !== 'run' && action.kind !== 'tutor') {
      if (!uuid.test(action.id)) return missing();
      if (action.kind === 'upload') {
        if (!['temporary','saved','finalize'].includes(action.action)) return missing();
        await requireEmptyBody(request,signal);
        if (signal.aborted) return timeout();
        const result = await client.rpc('course_ai_upload',{p_id:action.id,p_action:action.action}).throwOnError();
        return signal.aborted ? timeout() : project(result.data);
      }
      if (action.kind === 'export') {
        if (!uuid.test(action.version)) return missing();
        const result = await client.rpc('course_ai_export',{
          p_document:action.id,p_source:action.version,
        }).throwOnError();
        return signal.aborted ? timeout() : download(result.data,'document');
      }
      if (action.kind === 'cancel') {
        await requireEmptyBody(request, signal);
        if (signal.aborted) return timeout();
        const result = await client.rpc('course_ai_cancel', {p_run: action.id}).throwOnError();
        return signal.aborted ? timeout() : project(result.data);
      }
      if (action.kind === 'events') {
        const cursor = eventCursor(request);
        if (cursor === null) return reply(400, {error:'invalid_request'});
        const refresh = async (active: AbortSignal) => {
          const result = await client.rpc('course_ai_snapshot',{p_run: action.id})
            .abortSignal(AbortSignal.any([active,AbortSignal.timeout(3000)])).throwOnError();
          return result.data;
        };
        const initial = await refresh(signal);
        if (signal.aborted) return timeout();
        return initial === null ? missing() : runStream(action.id,cursor,initial,signal,refresh);
      }
      if (action.kind === 'indexing') {
        if (!/^[a-f0-9]{64}$/.test(action.key) || !['cancel','retry'].includes(action.action)) return missing();
        await requireEmptyBody(request, signal);
        if (signal.aborted) return timeout();
        const result = await client.rpc('course_ai_control', {
          p_document: action.id, p_key: action.key, p_action: action.action,
        }).throwOnError();
        return signal.aborted ? timeout() : project(result.data);
      }
      if (action.kind === 'file') {
        if (!uuid.test(action.version)) return missing();
        const head = request.method === 'HEAD';
        const range = request.headers.get('range');
        const {data: file} = await client.rpc('course_ai_file', {
          p_document: action.id, p_source: action.version, p_head: head,
          // Without a matching validator, If-Range requires the full response.
          ...(!head && range !== null && !request.headers.has('if-range') && {p_range: range}),
        }).throwOnError();
        if (signal.aborted) return timeout();
        if (file === null) return missing();
        return pdfResponse(file, head) ?? unavailable();
      }
      const result = action.kind === 'source'
        ? await client.rpc('course_ai_source', {p_document: action.id}).throwOnError()
        : await client.rpc('course_ai_snapshot', {p_run: action.id}).throwOnError();
      return signal.aborted ? timeout() : project(result.data);
    }
    const input = await readRunRequest(request, signal);
    if (signal.aborted) return timeout();
    const deferred = request.headers.get('prefer')?.toLowerCase() === 'respond-async';
    if (action.kind === 'tutor' && (deferred || classifyTutorRequest(input.message, {
      explicitDocumentIds:[input.documentId],
    }).intent !== 'course_tutor')) return reply(400,{error:'invalid_request'});
    const result = await client.rpc(deferred ? 'course_ai_enqueue' : 'course_ai_run', {
      p_request: input.clientRequestId, p_source: input.sourceVersion,
      p_document: input.documentId, p_message: input.message,
    }).throwOnError();
    if (!signal.aborted && action.kind === 'tutor' && result.data && typeof result.data === 'object' &&
        !Array.isArray(result.data) && result.data.state === 'completed') {
      const projection = projectFixtureTurn(input,result.data,(performance.now()-start)/1000);
      return Response.json(projection, {headers:{'Cache-Control':'private, no-store'}});
    }
    return signal.aborted ? timeout() : project(result.data, true);
  } catch (error) {
    if (signal.aborted) return timeout();
    if (error instanceof RequestError) return reply(error.status, {error:'invalid_request'});
    return unavailable();
  }
}

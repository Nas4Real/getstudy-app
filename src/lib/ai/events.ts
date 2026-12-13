import type { Json } from '@backend/database.types';

type ObjectValue = { [name: string]: Json | undefined };
const isObject = (value: Json | undefined): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const states = ['queued', 'running', 'failed', 'cancelled', 'completed'];
const headers = { 'Cache-Control': 'private, no-store, no-transform' };
const encoder = new TextEncoder();

export function eventCursor(request: Request) {
  const raw = request.headers.get('last-event-id') ?? '0';
  return /^(0|[1-9][0-9]{0,8})$/.test(raw) ? Number(raw) : null;
}

// Only lifecycle records are streamed before completion. The final block is
// rebuilt by the authorized snapshot RPC. No model deltas or worker payloads.
function batch(snapshot: Json, runId: string, cursor: number) {
  if (!isObject(snapshot) || snapshot.runId !== runId || !Array.isArray(snapshot.events)) return null;
  const events = snapshot.events;
  if (!events.length || events.length > 4) return null;
  let text = '';
  let terminal = false;
  for (const [index, event] of events.entries()) {
    if (!isObject(event) || event.seq !== index + 1 || typeof event.state !== 'string' ||
        !states.includes(event.state) || terminal) return null;
    terminal = event.state !== 'queued' && event.state !== 'running';
    if (index + 1 === events.length && event.state !== snapshot.state) return null;
    if (event.seq <= cursor) continue;
    const payload = {
      runId, seq: event.seq, state: event.state, at: event.at,
      eventId: event.eventId, payloadSha256: event.payloadSha256,
      ...(terminal && {outcome: snapshot.outcome}),
      ...(event.state === 'completed' && {citations: snapshot.citations}),
    };
    text += `id: ${event.seq}\nevent: run\ndata: ${JSON.stringify(payload)}\n\n`;
  }
  return {text, terminal, head: events.length};
}

function pause(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, 600);
    function done() {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', done, {once:true});
  });
}

export function runStream(runId: string, cursor: number, first: Json, lifetime: AbortSignal,
  refresh: (signal: AbortSignal) => Promise<Json>) {
  const initial = batch(first,runId,cursor);
  if (!initial) return Response.json({error:'temporarily_unavailable'},{status:503,headers});
  if (cursor > initial.head) return Response.json({error:'conflict'},{status:409,headers});
  if (initial.terminal && cursor === initial.head) return new Response(null,{status:204,headers});

  const reader = new AbortController();
  const signal = AbortSignal.any([lifetime,reader.signal]);
  let position = initial.head;
  let remaining = 28;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initial.text) controller.enqueue(encoder.encode(initial.text));
      if (initial.terminal) controller.close();
    },
    async pull(controller) {
      try {
        // No open database connection between bounded authoritative reads.
        while (!signal.aborted && remaining-- > 0) {
          await pause(signal);
          if (signal.aborted) break;
          const snapshot = await refresh(signal);
          if (signal.aborted) break;
          const update = batch(snapshot,runId,position);
          if (!update || update.head < position) break;
          if (!update.text) continue;
          position = update.head;
          controller.enqueue(encoder.encode(update.text));
          if (update.terminal) controller.close();
          return;
        }
      } catch {
        // Do not disclose why the previously authorized run became unavailable.
      }
      if (!reader.signal.aborted) {
        controller.enqueue(encoder.encode('event: unavailable\ndata: {}\n\n'));
        controller.close();
      }
    },
    cancel() { reader.abort(); },
  });
  return new Response(body,{headers:{
    ...headers,'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no',
    'X-Content-Type-Options':'nosniff',
  }});
}

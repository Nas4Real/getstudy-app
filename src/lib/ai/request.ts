export type RunRequest = {
  clientRequestId: string;
  message: string;
  documentId: string;
  sourceVersion: string;
};

export class RequestError extends Error {
  readonly status: 400 | 413 | 415;

  constructor(status: RequestError["status"]) {
    super("Invalid assistant request");
    this.status = status;
  }
}

const MAX_BYTES = 32 * 1024;
const MAX_SCALARS = 4000;
const JSON_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

async function readBody(request: Request, signal: AbortSignal, limit = MAX_BYTES): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400);
  const bytes = new Uint8Array(limit);
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, {once:true});
  let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        throw new RequestError(limit === 0 ? 400 : 413);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    signal.throwIfAborted();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

// Empty POSTs can have a stream. Inspect it even without Content-Length.
export async function requireEmptyBody(request: Request, signal: AbortSignal) {
  if (request.body) await readBody(request, signal, 0);
}

// JSON.parse collapses duplicate names. This flat schema requires exactly four
// member separators on the wire AND all four distinct keys after decoding.
function checkEnvelope(text: string) {
  let quoted = false;
  let members = 0;
  let opened = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === "\\") i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted) {
      if (char === "[" || (opened && char === "{")) throw new RequestError(400);
      if (char === "{") opened = true;
      if (char === ":") members++;
    }
  }
  if (members !== 4) throw new RequestError(400);
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new RequestError(400);
  return value;
}

export async function readRunRequest(request: Request, signal = request.signal): Promise<RunRequest> {
  const encoding = request.headers.get("content-encoding") ?? "identity";
  if (!JSON_TYPE.test(request.headers.get("content-type") ?? "") || encoding.toLowerCase() !== "identity") {
    throw new RequestError(415);
  }

  try {
    const text = await readBody(request, signal);
    checkEnvelope(text);
    const fields: Record<string, unknown> = JSON.parse(text);
    for (const key of ["message", "documentId", "sourceVersion", "clientRequestId"]) {
      if (!Object.hasOwn(fields, key)) throw new RequestError(400);
    }
    const { message } = fields;
    if (typeof message !== "string" || !message.trim() || /[\0\uD800-\uDFFF]/u.test(message)) {
      throw new RequestError(400);
    }
    if ([...message].length > MAX_SCALARS) throw new RequestError(413);
    return {
      clientRequestId: uuid(fields.clientRequestId),
      message,
      documentId: uuid(fields.documentId),
      sourceVersion: uuid(fields.sourceVersion),
    };
  } catch (error) {
    // Stream and JSON exceptions can contain private request data.
    if (error instanceof RequestError) throw error;
    throw new RequestError(400);
  }
}

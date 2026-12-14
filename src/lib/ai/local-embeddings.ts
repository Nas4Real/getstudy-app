import { E5_SMALL_SPACE, validateUnitVector } from './retrieval.ts';

const MAX_RESPONSE_BYTES = 16_384;
const DEFAULT_TIMEOUT_MS = 500;
const MIN_TOKEN_LENGTH = 24;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface LocalEmbeddingConfig {
  readonly endpoint: URL;
  readonly token: string;
}

export interface LocalEmbeddingOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function isValidToken(token: string | undefined): token is string {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || token !== token.trim()) {
    return false;
  }
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function parseLocalEmbeddingConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LocalEmbeddingConfig | null {
  const rawUrl = env.GETSTUDY_LOCAL_EMBEDDINGS_URL?.trim();
  const token = env.GETSTUDY_LOCAL_EMBEDDINGS_TOKEN;
  if (!rawUrl || !isValidToken(token)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  // Strictly loopback-only HTTP transport: student queries can never leave the local host.
  if (parsed.protocol !== 'http:') return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;

  return {
    endpoint: new URL('/embed', parsed.origin),
    token,
  };
}

export async function getLocalAssistantEmbedding(
  question: string,
  requestSignal: AbortSignal,
  options: LocalEmbeddingOptions = {},
): Promise<string | undefined> {
  if (typeof question !== 'string' || !question.trim() || requestSignal.aborted) {
    return undefined;
  }
  const config = parseLocalEmbeddingConfig(options.env ?? process.env);
  if (!config) return undefined;

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 2000)
      : DEFAULT_TIMEOUT_MS;

  try {
    const response = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ question: question.trim() }),
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(timeoutMs)]),
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok || !response.body) return undefined;

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          void reader.cancel().catch(() => {});
          return undefined;
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      reader.releaseLock();
    }

    const parsed = JSON.parse(body) as { model?: unknown; revision?: unknown; embedding?: unknown } | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.model !== E5_SMALL_SPACE.model ||
      parsed.revision !== E5_SMALL_SPACE.revision
    ) {
      return undefined;
    }

    const unit = validateUnitVector(parsed.embedding, E5_SMALL_SPACE);
    return JSON.stringify(Array.from(unit));
  } catch {
    // Keyword retrieval remains available whenever the local encoder is absent, busy, or timed out.
    return undefined;
  }
}

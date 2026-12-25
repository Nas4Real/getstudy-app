import { E5_SMALL_SPACE, validateUnitVector } from './retrieval.ts';

export const EXPECTED_EMBEDDING_SPACE = 'multilingual-e5-small:v1:384';

const MAX_RESPONSE_BYTES = 16_384;
const DEFAULT_LOCAL_TIMEOUT_MS = 500;
const DEFAULT_REMOTE_TIMEOUT_MS = 1500;
const MIN_TOKEN_LENGTH = 24;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const IPV4_LITERAL_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

export interface LocalEmbeddingConfig {
  readonly endpoint: URL;
  readonly token: string;
}

export interface RemoteEmbeddingConfig {
  readonly endpoint: URL;
  readonly token: string;
  readonly mode: 'remote_https';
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

/**
 * Opt-in private authenticated HTTPS embedding endpoint for operator-owned, zero-retention
 * self-hosted E5 inference services (e.g. private Fly/Container deployment reachable from Vercel).
 * Off by default; requires an explicit hostname allowlist and rejects all IP literals.
 */
export function parseRemoteEmbeddingConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): RemoteEmbeddingConfig | null {
  const rawUrl = env.GETSTUDY_REMOTE_EMBEDDINGS_URL?.trim();
  const token = env.GETSTUDY_REMOTE_EMBEDDINGS_TOKEN;
  const rawAllowedHosts = env.GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS?.trim();
  if (!rawUrl || !rawAllowedHosts || !isValidToken(token)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  // Reject all IPv4 and IPv6 literals (including IPv6-mapped IPv4 like [::ffff:169.254.169.254])
  if (IPV4_LITERAL_RE.test(host) || host.includes(':')) {
    return null;
  }

  const allowedHosts = new Set(
    rawAllowedHosts
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0 && !IPV4_LITERAL_RE.test(entry) && !entry.includes(':')),
  );
  if (!allowedHosts.has(host)) {
    return null;
  }

  return {
    endpoint: new URL('/embed', parsed.origin),
    token,
    mode: 'remote_https',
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
  const env = options.env ?? process.env;
  const localConfig = parseLocalEmbeddingConfig(env);
  const remoteConfig = localConfig ? null : parseRemoteEmbeddingConfig(env);
  const config = localConfig ?? remoteConfig;
  if (!config) return undefined;

  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = remoteConfig ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 2000)
      : defaultTimeoutMs;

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

    const parsed = JSON.parse(body) as {
      model?: unknown;
      revision?: unknown;
      space?: unknown;
      embedding?: unknown;
      truncated?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.model !== E5_SMALL_SPACE.model ||
      parsed.revision !== E5_SMALL_SPACE.revision
    ) {
      return undefined;
    }
    if (parsed.space !== undefined && parsed.space !== EXPECTED_EMBEDDING_SPACE) {
      return undefined;
    }
    if (parsed.truncated !== undefined && typeof parsed.truncated !== 'boolean') {
      return undefined;
    }

    const unit = validateUnitVector(parsed.embedding, E5_SMALL_SPACE);
    return JSON.stringify(Array.from(unit));
  } catch {
    // Keyword retrieval remains available whenever the encoder is absent, busy, or timed out.
    return undefined;
  }
}

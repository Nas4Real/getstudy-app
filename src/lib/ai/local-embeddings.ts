import { E5_SMALL_SPACE, validateUnitVector } from './retrieval.ts';

export const EXPECTED_EMBEDDING_SPACE = 'multilingual-e5-small:v1:384';

const MAX_RESPONSE_BYTES = 16_384;
const DEFAULT_LOCAL_TIMEOUT_MS = 500;
const DEFAULT_REMOTE_TIMEOUT_MS = 2500;
const MAX_CALLER_TIMEOUT_MS = 2500;
const MIN_TOKEN_LENGTH = 24;
const OIDC_JWT_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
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
  readonly oidcToken?: string | null;
}

function sanitizeOidcJwt(token: string | null | undefined): string | null {
  if (typeof token !== 'string' || token.length > 8192 || token !== token.trim()) {
    return null;
  }
  return OIDC_JWT_RE.test(token) ? token : null;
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

export type EmbeddingFallbackReason =
  | 'none'
  | 'empty_question'
  | 'aborted'
  | 'unconfigured'
  | 'timeout'
  | 'http_error'
  | 'body_too_large'
  | 'invalid_response'
  | 'unavailable';

export type EmbeddingSourceMode = 'none' | 'local' | 'remote_https';

export interface EmbeddingFetchOutcome {
  readonly vector: string | undefined;
  readonly fallbackReason: EmbeddingFallbackReason;
  readonly source: EmbeddingSourceMode;
  readonly durationMs: number;
  readonly truncated?: boolean;
}

export async function getLocalAssistantEmbeddingDetailed(
  question: string,
  requestSignal: AbortSignal,
  options: LocalEmbeddingOptions = {},
): Promise<EmbeddingFetchOutcome> {
  const startedAt = performance.now();
  let sourceMode: EmbeddingSourceMode = 'none';
  const finish = (
    vector: string | undefined,
    fallbackReason: EmbeddingFallbackReason,
    truncated?: boolean,
  ): EmbeddingFetchOutcome => ({
    vector,
    fallbackReason,
    source: sourceMode,
    durationMs: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
    ...(truncated !== undefined ? { truncated } : {}),
  });

  if (typeof question !== 'string' || !question.trim()) {
    return finish(undefined, 'empty_question');
  }
  if (requestSignal.aborted) {
    return finish(undefined, 'aborted');
  }
  const env = options.env ?? process.env;
  const localConfig = parseLocalEmbeddingConfig(env);
  const remoteConfig = localConfig ? null : parseRemoteEmbeddingConfig(env);
  const config = localConfig ?? remoteConfig;
  if (!config) return finish(undefined, 'unconfigured');
  sourceMode = remoteConfig ? 'remote_https' : 'local';

  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = remoteConfig ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_CALLER_TIMEOUT_MS)
      : defaultTimeoutMs;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);

  const oidcJwt = remoteConfig ? sanitizeOidcJwt(options.oidcToken) : null;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    'Content-Type': 'application/json',
    'X-Request-Deadline-Ms': String(Math.max(50, Math.round(timeoutMs))),
  };
  if (oidcJwt) {
    headers['x-vercel-trusted-oidc-idp-token'] = oidcJwt;
    headers['x-getstudy-caller-oidc-token'] = oidcJwt;
  }

  try {
    const response = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: question.trim() }),
      signal: AbortSignal.any([requestSignal, timeoutSignal]),
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok || !response.body) {
      return finish(undefined, 'http_error');
    }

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
          return finish(undefined, 'body_too_large');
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
      return finish(undefined, 'invalid_response');
    }
    if (parsed.space !== undefined && parsed.space !== EXPECTED_EMBEDDING_SPACE) {
      return finish(undefined, 'invalid_response');
    }
    if (parsed.truncated !== undefined && typeof parsed.truncated !== 'boolean') {
      return finish(undefined, 'invalid_response');
    }

    const unit = validateUnitVector(parsed.embedding, E5_SMALL_SPACE);
    return finish(
      JSON.stringify(Array.from(unit)),
      'none',
      typeof parsed.truncated === 'boolean' ? parsed.truncated : undefined,
    );
  } catch (err) {
    if (requestSignal.aborted) return finish(undefined, 'aborted');
    if (timeoutSignal.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
      return finish(undefined, 'timeout');
    }
    if (err instanceof SyntaxError) {
      return finish(undefined, 'invalid_response');
    }
    // Keyword retrieval remains available whenever the encoder is absent, busy, or timed out.
    return finish(undefined, 'unavailable');
  }
}

export async function getLocalAssistantEmbedding(
  question: string,
  requestSignal: AbortSignal,
  options: LocalEmbeddingOptions = {},
): Promise<string | undefined> {
  const outcome = await getLocalAssistantEmbeddingDetailed(question, requestSignal, options);
  return outcome.vector;
}

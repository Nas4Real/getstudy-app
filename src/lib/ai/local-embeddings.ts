import { E5_SMALL_SPACE, validateUnitVector } from './retrieval.ts';

export const EXPECTED_EMBEDDING_SPACE = 'multilingual-e5-small:v1:384';

const MAX_RESPONSE_BYTES = 16_384;
const DEFAULT_LOCAL_TIMEOUT_MS = 500;
const DEFAULT_REMOTE_TIMEOUT_MS = 2500;
export const DEFAULT_INTERACTIVE_REMOTE_TIMEOUT_MS = 800;
const MIN_CALLER_TIMEOUT_MS = 200;
const MAX_CALLER_TIMEOUT_MS = 2500;
export const DEFAULT_BREAKER_COOLDOWN_MS = 60_000;
const MIN_BREAKER_COOLDOWN_MS = 5_000;
const MAX_BREAKER_COOLDOWN_MS = 300_000;
const MAX_BREAKER_ORIGINS = 8;
const DEFAULT_WARM_TIMEOUT_MS = 12_000;
const MAX_WARM_TIMEOUT_MS = 20_000;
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
  readonly enableCircuitBreaker?: boolean;
  readonly nowMs?: () => number;
}

export type EmbeddingCircuitState = 'closed' | 'open' | 'half_open';

interface CircuitEntry {
  state: EmbeddingCircuitState;
  consecutiveFailures: number;
  openedUntilMs: number;
  probeInFlight: boolean;
  probeId: number;
  warmRecoveredThisCycle: boolean;
}

const circuitByOrigin = new Map<string, CircuitEntry>();
const inFlightWarmByOrigin = new Map<string, Promise<WarmEmbeddingOutcome>>();
let nextProbeSeq = 1;

export function resolveInteractiveEmbeddingTimeoutMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_INTERACTIVE_REMOTE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_INTERACTIVE_REMOTE_TIMEOUT_MS;
  return Math.max(MIN_CALLER_TIMEOUT_MS, Math.min(MAX_CALLER_TIMEOUT_MS, parsed));
}

export function resolveEmbeddingBreakerCooldownMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.GETSTUDY_EMBEDDINGS_BREAKER_COOLDOWN_MS?.trim();
  if (!raw) return DEFAULT_BREAKER_COOLDOWN_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_BREAKER_COOLDOWN_MS;
  return Math.max(MIN_BREAKER_COOLDOWN_MS, Math.min(MAX_BREAKER_COOLDOWN_MS, parsed));
}

function getOrCreateCircuitEntry(origin: string): CircuitEntry {
  const existing = circuitByOrigin.get(origin);
  if (existing) {
    // True O(1) LRU refresh: move recently used origin to the tail.
    circuitByOrigin.delete(origin);
    circuitByOrigin.set(origin, existing);
    return existing;
  }
  if (circuitByOrigin.size >= MAX_BREAKER_ORIGINS) {
    const oldestKey = circuitByOrigin.keys().next().value;
    if (oldestKey !== undefined) {
      circuitByOrigin.delete(oldestKey);
    }
  }
  const created: CircuitEntry = {
    state: 'closed',
    consecutiveFailures: 0,
    openedUntilMs: 0,
    probeInFlight: false,
    probeId: 0,
    warmRecoveredThisCycle: false,
  };
  circuitByOrigin.set(origin, created);
  return created;
}

export function getEmbeddingCircuitBreakerState(
  origin: string,
  nowMs: number = performance.now(),
): {
  readonly state: EmbeddingCircuitState;
  readonly consecutiveFailures: number;
  readonly remainingCooldownMs: number;
  readonly probeInFlight: boolean;
} {
  const entry = circuitByOrigin.get(origin);
  if (!entry) {
    return { state: 'closed', consecutiveFailures: 0, remainingCooldownMs: 0, probeInFlight: false };
  }
  if (entry.state === 'open' && nowMs >= entry.openedUntilMs) {
    return {
      state: 'half_open',
      consecutiveFailures: entry.consecutiveFailures,
      remainingCooldownMs: 0,
      probeInFlight: entry.probeInFlight,
    };
  }
  return {
    state: entry.state,
    consecutiveFailures: entry.consecutiveFailures,
    remainingCooldownMs: entry.state === 'open' ? Math.max(0, entry.openedUntilMs - nowMs) : 0,
    probeInFlight: entry.probeInFlight,
  };
}

export function resetEmbeddingCircuitBreakerForTests(): void {
  circuitByOrigin.clear();
  inFlightWarmByOrigin.clear();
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
  | 'circuit_open'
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

  const useBreaker =
    options.enableCircuitBreaker !== undefined ? options.enableCircuitBreaker : remoteConfig !== null;
  const nowFn = options.nowMs ?? (() => performance.now());
  const breakerOrigin = config.endpoint.origin;
  const cooldownMs = resolveEmbeddingBreakerCooldownMs(env);
  let acquiredProbeId = 0;

  if (useBreaker) {
    const entry = getOrCreateCircuitEntry(breakerOrigin);
    const now = nowFn();
    if (entry.state === 'open') {
      if (now < entry.openedUntilMs) {
        return finish(undefined, 'circuit_open');
      }
      entry.state = 'half_open';
    }
    if (entry.state === 'half_open') {
      if (entry.probeInFlight) {
        return finish(undefined, 'circuit_open');
      }
      acquiredProbeId = nextProbeSeq++;
      entry.probeId = acquiredProbeId;
      entry.probeInFlight = true;
    }
  }

  const releaseOwnedProbe = () => {
    if (!useBreaker || acquiredProbeId === 0) return;
    const entry = circuitByOrigin.get(breakerOrigin);
    if (entry && entry.probeId === acquiredProbeId) {
      entry.probeInFlight = false;
    }
  };

  const recordBreakerSuccess = () => {
    if (!useBreaker) return;
    const entry = getOrCreateCircuitEntry(breakerOrigin);
    if (acquiredProbeId !== 0 && entry.probeId === acquiredProbeId) {
      entry.probeInFlight = false;
    }
    entry.state = 'closed';
    entry.consecutiveFailures = 0;
    entry.openedUntilMs = 0;
    entry.warmRecoveredThisCycle = false;
  };

  const recordBreakerFailure = (reason: EmbeddingFallbackReason) => {
    if (!useBreaker) return;
    const entry = getOrCreateCircuitEntry(breakerOrigin);
    const ownsProbe = acquiredProbeId !== 0 && entry.probeId === acquiredProbeId;
    if (ownsProbe) {
      entry.probeInFlight = false;
    }
    if (reason === 'aborted') {
      // Caller disconnect never trips the breaker; only releases our own probe if held.
      return;
    }
    // If another caller currently owns an active half_open probe, do not clobber it from a stale closed call.
    if (!ownsProbe && entry.state === 'half_open' && entry.probeInFlight) {
      return;
    }
    entry.consecutiveFailures += 1;
    // Open immediately on timeout (cold scale-to-zero container) or failed owned half-open probe,
    // or after 2 consecutive transport/HTTP failures.
    if (reason === 'timeout' || ownsProbe || entry.consecutiveFailures >= 2) {
      entry.state = 'open';
      entry.openedUntilMs = nowFn() + cooldownMs;
    }
  };

  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = remoteConfig ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_CALLER_TIMEOUT_MS)
      : defaultTimeoutMs;

  let timeoutSignal: AbortSignal | null = null;
  try {
    timeoutSignal = AbortSignal.timeout(timeoutMs);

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

    const response = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: question.trim() }),
      signal: AbortSignal.any([requestSignal, timeoutSignal]),
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      recordBreakerFailure('http_error');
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
          recordBreakerFailure('body_too_large');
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
      recordBreakerFailure('invalid_response');
      return finish(undefined, 'invalid_response');
    }
    if (parsed.space !== undefined && parsed.space !== EXPECTED_EMBEDDING_SPACE) {
      recordBreakerFailure('invalid_response');
      return finish(undefined, 'invalid_response');
    }
    if (parsed.truncated !== undefined && typeof parsed.truncated !== 'boolean') {
      recordBreakerFailure('invalid_response');
      return finish(undefined, 'invalid_response');
    }

    const unit = validateUnitVector(parsed.embedding, E5_SMALL_SPACE);
    recordBreakerSuccess();
    return finish(
      JSON.stringify(Array.from(unit)),
      'none',
      typeof parsed.truncated === 'boolean' ? parsed.truncated : undefined,
    );
  } catch (err) {
    if (requestSignal.aborted) {
      recordBreakerFailure('aborted');
      return finish(undefined, 'aborted');
    }
    if (timeoutSignal?.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
      recordBreakerFailure('timeout');
      return finish(undefined, 'timeout');
    }
    if (err instanceof SyntaxError) {
      recordBreakerFailure('invalid_response');
      return finish(undefined, 'invalid_response');
    }
    // Keyword retrieval remains available whenever the encoder is absent, busy, or timed out.
    recordBreakerFailure('unavailable');
    return finish(undefined, 'unavailable');
  } finally {
    releaseOwnedProbe();
  }
}

export interface WarmEmbeddingOutcome {
  readonly ok: boolean;
  readonly outcome: 'warmed' | 'unconfigured' | 'http_error' | 'timeout' | 'unavailable';
  readonly durationMs: number;
}

/**
 * Best-effort, zero-PII background warm-up ping (`GET /healthz`) for the scale-to-zero
 * remote ONNX embedding container. Piggybacked on the existing `wake-pdf-indexer` schedule
 * (0 new Vercel schedules) and on post-timeout `after()` background wake-ups.
 *
 * Concurrency & breaker safety:
 * - Coalesces concurrent warm calls per origin (no warm storms).
 * - Always cancels/drains the HTTP response body to avoid socket leaks.
 * - On 200 OK, advances an `open` breaker to `half_open` AT MOST ONCE per open cycle
 *   (and never touches `closed` failure counts or an active `half_open` probe), so a warm
 *   container with degraded `/embed` latency stays protected by the 60s breaker.
 */
export async function warmRemoteEmbeddingService(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: typeof fetch;
    readonly oidcToken?: string | null;
    readonly timeoutMs?: number;
  } = {},
): Promise<WarmEmbeddingOutcome> {
  const remoteConfig = parseRemoteEmbeddingConfig(options.env ?? process.env);
  if (!remoteConfig) {
    return { ok: false, outcome: 'unconfigured', durationMs: 0 };
  }

  const origin = remoteConfig.endpoint.origin;
  const existingWarm = inFlightWarmByOrigin.get(origin);
  if (existingWarm) {
    return existingWarm;
  }

  const runWarm = (async (): Promise<WarmEmbeddingOutcome> => {
    const startedAt = performance.now();
    const finish = (
      ok: boolean,
      outcome: WarmEmbeddingOutcome['outcome'],
    ): WarmEmbeddingOutcome => ({
      ok,
      outcome,
      durationMs: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
    });

    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, MAX_WARM_TIMEOUT_MS)
        : DEFAULT_WARM_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const oidcJwt = sanitizeOidcJwt(options.oidcToken);
    const headers: Record<string, string> = {};
    if (oidcJwt) {
      headers['x-vercel-trusted-oidc-idp-token'] = oidcJwt;
      headers['x-getstudy-caller-oidc-token'] = oidcJwt;
    }

    let res: Response | null = null;
    try {
      res = await fetchImpl(new URL('/healthz', origin), {
        method: 'GET',
        headers,
        signal: timeoutSignal,
        cache: 'no-store',
        redirect: 'error',
      });
      if (!res.ok) {
        return finish(false, 'http_error');
      }
      const entry = circuitByOrigin.get(origin);
      if (entry && entry.state === 'open' && !entry.probeInFlight && !entry.warmRecoveredThisCycle) {
        entry.warmRecoveredThisCycle = true;
        entry.state = 'half_open';
        entry.openedUntilMs = 0;
      }
      return finish(true, 'warmed');
    } catch (err) {
      if (timeoutSignal.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
        return finish(false, 'timeout');
      }
      return finish(false, 'unavailable');
    } finally {
      await res?.body?.cancel().catch(() => {});
    }
  })();

  if (inFlightWarmByOrigin.size >= MAX_BREAKER_ORIGINS) {
    const oldestKey = inFlightWarmByOrigin.keys().next().value;
    if (oldestKey !== undefined) {
      inFlightWarmByOrigin.delete(oldestKey);
    }
  }
  inFlightWarmByOrigin.set(origin, runWarm);
  try {
    return await runWarm;
  } finally {
    if (inFlightWarmByOrigin.get(origin) === runWarm) {
      inFlightWarmByOrigin.delete(origin);
    }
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

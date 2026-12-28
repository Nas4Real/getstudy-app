import { createHash, createPublicKey, createVerify, timingSafeEqual, type JsonWebKey as CryptoJsonWebKey } from 'node:crypto';

const MIN_TOKEN_LENGTH = 24;
const OIDC_JWT_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const IPV4_LITERAL_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ISSUER_PATH_RE = /^\/[A-Za-z0-9._-]{1,120}$/;
const ALLOWED_OIDC_ENVS = new Set(['production', 'preview', 'development', 'staging']);
const MAX_JWKS_BYTES = 65_536;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 60 * 1000;
const CLOCK_SKEW_SEC = 30;

/**
 * Strictly allowlisted lease-fenced & operational RPCs callable via the
 * narrowly privileged PDF Indexer Broker (`/api/ops/pdf-indexer-broker/rpc`).
 *
 * Explicitly excludes:
 *  - `get_document_index_source` (arbitrary unleased document lookup)
 *  - `replace_document_pdf_passages*` (unleased writes)
 *  - ALL `course_ai.*` financial ledger / emergency_controls / studio RPCs
 *  - ALL `auth.*` / admin / student workspace RPCs
 */
export const ALLOWED_PDF_INDEXER_BROKER_RPCS: ReadonlySet<string> = new Set([
  'is_pdf_ingestion_enabled',
  'claim_pdf_index_job_v4',
  'claim_pdf_index_job_v3',
  'get_document_index_source_lease',
  'renew_pdf_index_lease',
  'finish_pdf_index_lease',
  'stage_pdf_index_batch_lease',
  'publish_pdf_evidence_lease',
  'publish_pdf_evidence_lease_v2',
  'commit_staged_pdf_evidence_lease',
  'commit_staged_pdf_evidence_lease_v2',
  'lookup_pdf_ocr_reuse_lease',
  'lookup_pdf_embedding_reuse_lease',
  'record_pdf_worker_heartbeat',
  'record_pdf_index_metric',
  'get_pdf_index_health',
]);

export interface PdfIndexerClientConfig {
  readonly endpoint: URL;
  readonly token: string;
  readonly isLoopback: boolean;
}

export interface PdfIndexerWakeOutcome {
  readonly ok: boolean;
  readonly outcome: 'woken' | 'unconfigured' | 'http_error' | 'timeout' | 'unavailable';
  readonly status?: number;
  readonly processed?: number;
}

export interface BrokerOidcPolicy {
  readonly issuer: string;
  readonly audience: string;
  readonly ownerId: string;
  readonly allowedProjectIds: ReadonlySet<string>;
  readonly allowedEnvironments: ReadonlySet<string>;
  readonly jwksUrl: string;
}

export function isValidServiceToken(token: string | undefined): token is string {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || token !== token.trim()) {
    return false;
  }
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function sanitizeOidcJwt(token: string | null | undefined): string | null {
  if (typeof token !== 'string' || token.length > 8192 || token !== token.trim()) {
    return null;
  }
  return OIDC_JWT_RE.test(token) ? token : null;
}

export function parsePdfIndexerClientConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PdfIndexerClientConfig | null {
  const rawUrl = env.GETSTUDY_PDF_INDEXER_URL?.trim();
  const token = env.GETSTUDY_PDF_INDEXER_TOKEN;
  if (!rawUrl || !isValidServiceToken(token)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;

  const host = parsed.hostname.toLowerCase();
  if (!host) return null;

  if (LOOPBACK_HOSTS.has(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { endpoint: new URL('/wake', parsed.origin), token, isLoopback: true };
  }

  if (parsed.protocol !== 'https:') return null;
  if (host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (IPV4_LITERAL_RE.test(host) || host.includes(':')) return null;

  const rawAllowedHosts = env.GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS?.trim();
  if (!rawAllowedHosts) return null;
  const allowedHosts = new Set(
    rawAllowedHosts
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0 && !IPV4_LITERAL_RE.test(entry) && !entry.includes(':')),
  );
  if (!allowedHosts.has(host)) return null;

  return { endpoint: new URL('/wake', parsed.origin), token, isLoopback: false };
}

export async function triggerPdfIndexerWake(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly oidcToken?: string | null;
  readonly maxJobs?: number;
  readonly wallBudgetSeconds?: number;
  readonly timeoutMs?: number;
} = {}): Promise<PdfIndexerWakeOutcome> {
  const cfg = parsePdfIndexerClientConfig(options.env ?? process.env);
  if (!cfg) {
    return { ok: false, outcome: 'unconfigured' };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 500
      ? Math.min(options.timeoutMs, 240_000)
      : 20_000;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.token}`,
    'Content-Type': 'application/json',
  };
  const oidcJwt = cfg.isLoopback ? null : sanitizeOidcJwt(options.oidcToken);
  if (oidcJwt) {
    headers['x-vercel-trusted-oidc-idp-token'] = oidcJwt;
    headers['x-getstudy-caller-oidc-token'] = oidcJwt;
  }

  const maxJobs =
    typeof options.maxJobs === 'number' && Number.isSafeInteger(options.maxJobs)
      ? Math.max(1, Math.min(options.maxJobs, 10))
      : 4;
  const wallBudgetSeconds =
    typeof options.wallBudgetSeconds === 'number' && Number.isFinite(options.wallBudgetSeconds)
      ? Math.max(5, Math.min(Math.floor(options.wallBudgetSeconds), 230))
      : Math.max(5, Math.min(Math.floor((timeoutMs - 3000) / 1000), 230));

  try {
    const response = await fetchImpl(cfg.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ max_jobs: maxJobs, wall_budget_seconds: wallBudgetSeconds }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) {
      return { ok: false, outcome: 'http_error', status: response.status };
    }
    let processed: number | undefined;
    try {
      const json = (await response.json()) as { processed?: unknown };
      if (typeof json.processed === 'number' && Number.isFinite(json.processed)) {
        processed = json.processed;
      }
    } catch {
      // Non-fatal: wake succeeded with 2xx.
    }
    return { ok: true, outcome: 'woken', status: response.status, processed };
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { ok: false, outcome: 'timeout' };
    }
    return { ok: false, outcome: 'unavailable' };
  }
}

export function parseBrokerOidcPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BrokerOidcPolicy | null {
  const keys = [
    'GETSTUDY_INDEXER_BROKER_OIDC_ISSUER',
    'GETSTUDY_INDEXER_BROKER_OIDC_AUDIENCE',
    'GETSTUDY_INDEXER_BROKER_OIDC_OWNER_ID',
    'GETSTUDY_INDEXER_BROKER_OIDC_PROJECT_IDS',
    'GETSTUDY_INDEXER_BROKER_OIDC_ENVIRONMENT',
  ] as const;
  const values = keys.map((k) => (env[k] ?? '').trim());
  if (values.every((v) => v.length === 0)) {
    return null;
  }
  if (values.some((v) => v.length === 0)) {
    throw new Error('Incomplete GETSTUDY_INDEXER_BROKER_OIDC_* configuration');
  }
  const [rawIssuer, rawAudience, ownerId, rawProjectIds, rawEnvs] = values;

  const issuerUrl = new URL(rawIssuer.replace(/\/+$/, ''));
  if (
    issuerUrl.protocol !== 'https:' ||
    issuerUrl.hostname !== 'oidc.vercel.com' ||
    issuerUrl.port ||
    !ISSUER_PATH_RE.test(issuerUrl.pathname)
  ) {
    throw new Error('Invalid GETSTUDY_INDEXER_BROKER_OIDC_ISSUER');
  }

  const audUrl = new URL(rawAudience.replace(/\/+$/, ''));
  if (
    audUrl.protocol !== 'https:' ||
    audUrl.hostname !== 'vercel.com' ||
    audUrl.port ||
    !ISSUER_PATH_RE.test(audUrl.pathname)
  ) {
    throw new Error('Invalid GETSTUDY_INDEXER_BROKER_OIDC_AUDIENCE');
  }

  if (!SAFE_ID_RE.test(ownerId)) {
    throw new Error('Invalid GETSTUDY_INDEXER_BROKER_OIDC_OWNER_ID');
  }

  const projectIds = new Set(
    rawProjectIds
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && SAFE_ID_RE.test(s)),
  );
  const environments = new Set(
    rawEnvs
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => ALLOWED_OIDC_ENVS.has(s)),
  );
  if (projectIds.size === 0 || environments.size === 0) {
    throw new Error('Empty OIDC project/environment allowlist');
  }

  const issuer = issuerUrl.toString().replace(/\/+$/, '');
  const audience = audUrl.toString().replace(/\/+$/, '');
  return {
    issuer,
    audience,
    ownerId,
    allowedProjectIds: projectIds,
    allowedEnvironments: environments,
    jwksUrl: `${issuer}/.well-known/jwks`,
  };
}

interface JwkRsaKey {
  readonly kty?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly kid?: string;
  readonly n?: string;
  readonly e?: string;
}

const jwksCache = new Map<string, { fetchedAt: number; keys: Map<string, JwkRsaKey> }>();

async function fetchJwksKeys(
  jwksUrl: string,
  kid: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<JwkRsaKey | null> {
  const cached = jwksCache.get(jwksUrl);
  if (cached && nowMs - cached.fetchedAt < JWKS_CACHE_TTL_MS && cached.keys.has(kid)) {
    return cached.keys.get(kid) ?? null;
  }
  if (cached && nowMs - cached.fetchedAt < JWKS_MIN_REFRESH_MS) {
    return null;
  }
  const resp = await fetchImpl(jwksUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(4000),
    cache: 'no-store',
    redirect: 'error',
  });
  if (!resp.ok) return null;
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_JWKS_BYTES) return null;
  const parsed = JSON.parse(text) as { keys?: unknown };
  if (!parsed || !Array.isArray(parsed.keys)) return null;
  const nextKeys = new Map<string, JwkRsaKey>();
  for (const item of parsed.keys) {
    if (!item || typeof item !== 'object') continue;
    const key = item as JwkRsaKey;
    if (
      key.kty === 'RSA' &&
      (key.alg === undefined || key.alg === 'RS256') &&
      (key.use === undefined || key.use === 'sig') &&
      typeof key.kid === 'string' &&
      key.kid.length > 0 &&
      typeof key.n === 'string' &&
      typeof key.e === 'string'
    ) {
      nextKeys.set(key.kid, key);
    }
  }
  jwksCache.set(jwksUrl, { fetchedAt: nowMs, keys: nextKeys });
  return nextKeys.get(kid) ?? null;
}

export async function verifyBrokerOidcJwt(
  rawJwt: string,
  policy: BrokerOidcPolicy,
  options?: { readonly fetchImpl?: typeof fetch; readonly nowSec?: number },
): Promise<boolean> {
  const token = sanitizeOidcJwt(rawJwt);
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, sigB64] = parts;

  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return false;
  }

  const nowSec = options?.nowSec ?? Date.now() / 1000;
  const jwk = await fetchJwksKeys(policy.jwksUrl, header.kid, options?.fetchImpl ?? fetch, nowSec * 1000).catch(
    () => null,
  );
  if (!jwk) return false;

  try {
    const pubKey = createPublicKey({ key: jwk as CryptoJsonWebKey, format: 'jwk' });
    const modulusBytes = Buffer.from(jwk.n!, 'base64url').length;
    if (modulusBytes < 256 || modulusBytes > 512) return false;
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`, 'ascii');
    verifier.end();
    if (!verifier.verify(pubKey, Buffer.from(sigB64, 'base64url'))) {
      return false;
    }
  } catch {
    return false;
  }

  const exp = typeof claims.exp === 'number' ? claims.exp : null;
  const nbf = typeof claims.nbf === 'number' ? claims.nbf : null;
  const iat = typeof claims.iat === 'number' ? claims.iat : null;
  if (exp === null || nowSec > exp + CLOCK_SKEW_SEC) return false;
  if (nbf !== null && nowSec + CLOCK_SKEW_SEC < nbf) return false;
  if (iat !== null && iat > nowSec + CLOCK_SKEW_SEC) return false;

  if (claims.iss !== policy.issuer) return false;
  const aud = claims.aud;
  const audOk = aud === policy.audience || (Array.isArray(aud) && aud.includes(policy.audience));
  if (!audOk) return false;
  if (claims.owner_id !== policy.ownerId) return false;
  if (typeof claims.project_id !== 'string' || !policy.allowedProjectIds.has(claims.project_id)) return false;
  if (typeof claims.environment !== 'string' || !policy.allowedEnvironments.has(claims.environment.toLowerCase())) {
    return false;
  }
  return true;
}

export function extractCallerOidcHeader(headers: Headers): string | null {
  const appToken = headers.get('x-getstudy-caller-oidc-token');
  const edgeToken = headers.get('x-vercel-trusted-oidc-idp-token');
  if (appToken !== null && edgeToken !== null) {
    const a = createHash('sha256').update(appToken, 'utf8').digest();
    const b = createHash('sha256').update(edgeToken, 'utf8').digest();
    if (!timingSafeEqual(a, b)) {
      return null;
    }
    return appToken.length > 0 ? appToken : null;
  }
  const chosen = appToken ?? edgeToken;
  return chosen !== null && chosen.length > 0 ? chosen : null;
}

export async function verifyIndexerBrokerRequest(
  request: Request,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: typeof fetch;
    readonly nowSec?: number;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const env = options?.env ?? process.env;
  const secret = env.GETSTUDY_INDEXER_BROKER_TOKEN;
  if (!isValidServiceToken(secret)) {
    return { ok: false, reason: 'broker_unconfigured' };
  }
  if (!constantTimeBearerEquals(request.headers.get('authorization'), secret)) {
    return { ok: false, reason: 'bearer_mismatch' };
  }

  let oidcPolicy: BrokerOidcPolicy | null;
  try {
    oidcPolicy = parseBrokerOidcPolicy(env);
  } catch {
    return { ok: false, reason: 'oidc_misconfigured' };
  }
  if (oidcPolicy) {
    // Strictly read caller OIDC header (never ambient x-vercel-oidc-token).
    const idpToken = extractCallerOidcHeader(request.headers);
    if (!idpToken) {
      return { ok: false, reason: 'oidc_rejected' };
    }
    const valid = await verifyBrokerOidcJwt(idpToken, oidcPolicy, {
      fetchImpl: options?.fetchImpl,
      nowSec: options?.nowSec,
    });
    if (!valid) {
      return { ok: false, reason: 'oidc_rejected' };
    }
  }
  return { ok: true };
}

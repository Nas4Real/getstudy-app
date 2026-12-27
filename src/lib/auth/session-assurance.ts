const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_POST_AUTH_PREFIXES = [
  '/dashboard',
  '/calendar',
  '/tasks',
  '/subjects',
  '/documents',
  '/flashcards',
  '/ai-assistant',
  '/notifications',
  '/settings',
  '/onboarding',
  '/reset-password',
  '/admin',
] as const;

export interface SessionAssuranceFactor {
  readonly status?: string | null;
  readonly factor_type?: string | null;
}

export interface SessionAssuranceUser {
  readonly id?: string;
  readonly email?: string | null;
  readonly is_anonymous?: boolean;
  readonly factors?: readonly SessionAssuranceFactor[] | null;
  readonly user_metadata?: Record<string, unknown>;
}

export interface SessionAssuranceClaims {
  readonly sub?: unknown;
  readonly aal?: unknown;
  readonly is_anonymous?: unknown;
  readonly session_id?: unknown;
}

export interface SessionAssuranceAuthClient {
  readonly auth: {
    getUser(): Promise<{
      readonly data: { readonly user: SessionAssuranceUser | null };
      readonly error: { readonly name?: string; readonly status?: number; readonly message?: string } | null;
    }>;
    getClaims?: () => Promise<{
      readonly data: { readonly claims?: SessionAssuranceClaims | null } | null;
      readonly error: unknown;
    }>;
    readonly mfa?: {
      getAuthenticatorAssuranceLevel?: () => Promise<{
        readonly data: {
          readonly currentLevel?: string | null;
          readonly nextLevel?: string | null;
        } | null;
        readonly error: unknown;
      }>;
    };
  };
}

export type VerifiedSessionFailureReason =
  | 'aborted'
  | 'unavailable'
  | 'unauthenticated'
  | 'anonymous'
  | 'mfa_aal2_required';

export type VerifiedSessionResult<TUser extends SessionAssuranceUser = SessionAssuranceUser> =
  | {
      readonly ok: true;
      readonly user: TUser;
      readonly aal: 'aal1' | 'aal2';
      readonly sessionId: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: VerifiedSessionFailureReason;
      readonly status: 401 | 403 | 503 | 504;
    };

/**
 * Returns hardened @supabase/ssr cookie options.
 * Sets Secure in production so auth cookies are never sent over plaintext HTTP (#35).
 */
export function getSupabaseServerCookieOptions(
  nodeEnv: string | undefined = process.env.NODE_ENV,
): { readonly secure: boolean } {
  return {
    secure: nodeEnv === 'production',
  };
}

export function hasVerifiedMfaFactor(
  user: { readonly factors?: readonly SessionAssuranceFactor[] | null } | null | undefined,
): boolean {
  if (!user || !Array.isArray(user.factors)) return false;
  return user.factors.some((factor) => factor?.status === 'verified');
}

export function isSafePostAuthNextPath(
  raw: string | null | undefined,
  fallback = '/dashboard',
): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return fallback;
  }
  const pathOnly = trimmed.split('?', 1)[0].split('#', 1)[0];
  const segments = pathOnly.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.' || seg.includes('%2e') || seg.includes('%2E'))) {
    return fallback;
  }
  const allowed = ALLOWED_POST_AUTH_PREFIXES.some(
    (prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`),
  );
  return allowed ? trimmed : fallback;
}

/**
 * Canonical server-side session assurance gate (#3, #21, #36):
 * 1. Verifies live session via auth.getUser() (revoked sessions fail immediately).
 * 2. Rejects anonymous sessions unconditionally.
 * 3. Binds validated user ID to JWT claims (sub, is_anonymous, session_id, aal).
 * 4. Fails closed with `mfa_aal2_required` whenever the account has any verified MFA
 *    factor (or nextLevel === 'aal2') and the current session is not `aal2`.
 */
export async function requireVerifiedSession<TUser extends SessionAssuranceUser>(
  client: SessionAssuranceAuthClient,
  options?: { readonly signal?: AbortSignal },
): Promise<VerifiedSessionResult<TUser>> {
  const signal = options?.signal;
  const hasGetClaims = typeof client.auth.getClaims === 'function';

  const [userRes, claimsRes] = await Promise.all([
    client.auth.getUser(),
    hasGetClaims ? client.auth.getClaims!() : Promise.resolve(null),
  ]);

  if (signal?.aborted) {
    return { ok: false, reason: 'aborted', status: 504 };
  }

  const authError = userRes.error;
  if (
    authError &&
    authError.name !== 'AuthSessionMissingError' &&
    ![400, 401, 403].includes(authError.status ?? 0)
  ) {
    return { ok: false, reason: 'unavailable', status: 503 };
  }

  const user = userRes.data?.user as TUser | null | undefined;
  if (authError || !user) {
    return { ok: false, reason: 'unauthenticated', status: 401 };
  }

  if (user.is_anonymous === true) {
    return { ok: false, reason: 'anonymous', status: 401 };
  }

  let claims: SessionAssuranceClaims | null = null;
  if (claimsRes !== null) {
    if (claimsRes.error) {
      // If MFA is enrolled we cannot trust assurance level without valid claims -> fail closed.
      if (hasVerifiedMfaFactor(user)) {
        return { ok: false, reason: 'mfa_aal2_required', status: 403 };
      }
      return { ok: false, reason: 'unauthenticated', status: 401 };
    }
    claims = claimsRes.data?.claims ?? null;
    if (claims) {
      if (claims.is_anonymous === true || (claims.is_anonymous !== undefined && claims.is_anonymous !== false)) {
        return { ok: false, reason: 'anonymous', status: 401 };
      }
      if (typeof user.id === 'string' && typeof claims.sub === 'string' && claims.sub !== user.id) {
        return { ok: false, reason: 'unauthenticated', status: 401 };
      }
    }
  }

  const claimsAal = claims?.aal === 'aal2' ? 'aal2' : claims?.aal === 'aal1' ? 'aal1' : null;
  const sessionId =
    typeof claims?.session_id === 'string' && UUID_RE.test(claims.session_id)
      ? claims.session_id
      : null;

  const enrolledMfa = hasVerifiedMfaFactor(user);
  if (enrolledMfa) {
    if (claimsAal === 'aal2') {
      return { ok: true, user, aal: 'aal2', sessionId };
    }
    if (typeof client.auth.mfa?.getAuthenticatorAssuranceLevel === 'function') {
      const aalRes = await client.auth.mfa.getAuthenticatorAssuranceLevel();
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted', status: 504 };
      }
      if (!aalRes.error && aalRes.data?.currentLevel === 'aal2') {
        return { ok: true, user, aal: 'aal2', sessionId };
      }
    }
    return { ok: false, reason: 'mfa_aal2_required', status: 403 };
  }

  // Defense-in-depth: if user.factors was omitted by the client/provider and JWT is not aal2,
  // consult getAuthenticatorAssuranceLevel when available so enrolled MFA is never missed.
  if (
    user.factors === undefined &&
    claimsAal !== 'aal2' &&
    typeof client.auth.mfa?.getAuthenticatorAssuranceLevel === 'function'
  ) {
    const aalRes = await client.auth.mfa.getAuthenticatorAssuranceLevel();
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', status: 504 };
    }
    if (aalRes.error) {
      return { ok: false, reason: 'unavailable', status: 503 };
    }
    if (aalRes.data?.nextLevel === 'aal2' && aalRes.data.currentLevel !== 'aal2') {
      return { ok: false, reason: 'mfa_aal2_required', status: 403 };
    }
    if (aalRes.data?.currentLevel === 'aal2') {
      return { ok: true, user, aal: 'aal2', sessionId };
    }
  }

  return {
    ok: true,
    user,
    aal: claimsAal ?? 'aal1',
    sessionId,
  };
}

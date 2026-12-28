/**
 * Fail-closed Staging Environment & Deployment Isolation Guard.
 *
 * Prevents accidental cross-environment leakage when Vercel Preview deployments
 * inherit unscoped Preview env vars or when CI / staging workers are misconfigured:
 *   1. Verifies RC / staging targets the explicitly approved staging Supabase project ref
 *      (and never loopback or forbidden production refs).
 *   2. Independently inspects BOTH NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY and
 *      NEXT_PUBLIC_SUPABASE_ANON_KEY (plus service/indexer keys) so inherited production
 *      JWTs cannot be shadowed, verifies all refs match, and blocks key-role swaps.
 *   3. Blocks forbidden production project refs (default: sxysbynbptjfefjcdoow) and
 *      GETSTUDY_AI_ENVIRONMENT=production in Preview, staging, or GitHub Actions CI.
 *   4. Blocks live OpenRouter / paid AI credentials on staging/CI unless explicitly authorized
 *      for a bounded staging AI evaluation (never permitted against production refs).
 *   5. Blocks all worker, embedding, crop, and reconciliation URLs / allowlists from targeting
 *      production hosts during staging/preview, and requires Vercel Protection Bypass + CRON_SECRET
 *      when targeting SSO-protected Preview deployments.
 */
import process from 'node:process';

export const DEFAULT_FORBIDDEN_PROD_PROJECT_REFS = ['sxysbynbptjfefjcdoow'];

export const DEFAULT_FORBIDDEN_PROD_PROJECT_IDS = ['prj_0TWdvJZh2o741Y8ja27psDxBRx77'];

export const DEFAULT_FORBIDDEN_PROD_HOSTS = [
  'getstudy-app-xi.vercel.app',
  'getstudy-app-nas-9c1f.vercel.app',
  'getstudy-app-git-main-nas-9c1f.vercel.app',
];

const FORBIDDEN_WEB_BUILD_ARTIFACT_CRED_KEYS = [
  'GETSTUDY_ARTIFACT_PUBLISH_TOKEN',
  'GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN',
];

const STAGING_SERVICE_TOKEN_KEYS = [
  'GETSTUDY_EMBEDDINGS_TOKEN',
  'GETSTUDY_EMBEDDINGS_SERVICE_TOKEN',
  'GETSTUDY_REMOTE_EMBEDDINGS_TOKEN',
  'GETSTUDY_LOCAL_EMBEDDINGS_TOKEN',
  'GETSTUDY_PDF_INDEXER_TOKEN',
  'GETSTUDY_INDEXER_BROKER_TOKEN',
  'GETSTUDY_PDF_PARSER_TOKEN',
  'GETSTUDY_SCI_SANDBOX_TOKEN',
];

const ALLOWED_NON_PROD_OIDC_ENVIRONMENTS = new Set(['preview', 'development', 'staging']);

const PROJECT_REF_RE = /^[a-z0-9]{20}$/;

function isLoopbackHost(hostname) {
  const h = (hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function extractSupabaseProjectRef(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { present: false, ref: null, host: null, isLoopback: false, error: null };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { present: true, ref: null, host: null, isLoopback: false, error: 'invalid_url' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { present: true, ref: null, host: parsed.hostname, isLoopback: false, error: 'url_has_credentials_or_query' };
  }
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHost(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { present: true, ref: null, host, isLoopback: true, error: 'invalid_protocol' };
    }
    return { present: true, ref: null, host, isLoopback: true, error: null };
  }
  if (parsed.protocol !== 'https:') {
    return { present: true, ref: null, host, isLoopback: false, error: 'non_https_remote_url' };
  }
  const m = host.match(/^([a-z0-9]{20})\.supabase\.co$/);
  if (!m) {
    return { present: true, ref: null, host, isLoopback: false, error: 'unrecognized_supabase_host' };
  }
  return { present: true, ref: m[1], host, isLoopback: false, error: null };
}

export function inspectSupabaseKey(rawKey, expectedKind) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return { present: false, format: null, ref: null, role: null, error: null };

  if (trimmed.startsWith('sb_publishable_')) {
    return {
      present: true,
      format: 'sb_publishable',
      ref: null,
      role: 'anon',
      error: expectedKind === 'service' ? 'publishable_key_used_as_service_key' : null,
    };
  }
  if (trimmed.startsWith('sb_secret_')) {
    return {
      present: true,
      format: 'sb_secret',
      ref: null,
      role: 'service_role',
      error: expectedKind === 'anon' ? 'secret_key_used_as_publishable_key' : null,
    };
  }

  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      const ref = typeof payload.ref === 'string' ? payload.ref.toLowerCase() : null;
      const role = typeof payload.role === 'string' ? payload.role : null;
      let error = null;
      if (expectedKind === 'anon' && role && role !== 'anon') {
        error = `unexpected_jwt_role_for_anon:${role}`;
      }
      if (expectedKind === 'service' && role && role !== 'service_role') {
        error = `unexpected_jwt_role_for_service:${role}`;
      }
      return { present: true, format: 'jwt', ref, role, error };
    } catch {
      return { present: true, format: 'malformed_jwt', ref: null, role: null, error: 'malformed_jwt_payload' };
    }
  }

  return { present: true, format: 'opaque', ref: null, role: null, error: null };
}

function parseCsvSet(raw, fallback) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return new Set(fallback.map((v) => v.toLowerCase()));
  return new Set(
    trimmed
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function checkNonProdEndpointUrl(envName, rawUrl, forbiddenProdHosts, errors, { allowLoopback = true } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    errors.push(`${envName} is not a valid URL`);
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (forbiddenProdHosts.has(host)) {
    errors.push(`${envName} targets forbidden production host (${host})`);
  }
  if (isLoopbackHost(host)) {
    if (!allowLoopback) {
      errors.push(`${envName} must not target loopback host (${host}) in hosted staging/preview`);
    }
  } else if (parsed.protocol !== 'https:') {
    errors.push(`${envName} must use https for non-loopback host (${host})`);
  }
  return parsed;
}

function checkAllowedHostsList(envName, rawHosts, forbiddenProdHosts, errors) {
  const trimmed = String(rawHosts || '').trim();
  if (!trimmed) return;
  for (const entry of trimmed.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (forbiddenProdHosts.has(entry)) {
      errors.push(`${envName} includes forbidden production host (${entry})`);
    }
  }
}

function checkForbiddenArtifactCreds(env, errors) {
  for (const key of FORBIDDEN_WEB_BUILD_ARTIFACT_CRED_KEYS) {
    if (String(env[key] || '').trim().length > 0) {
      errors.push(`${key} must not be present in application builds or runtime environments`);
    }
  }
}

function checkServiceTokenFormat(envName, rawValue, errors) {
  if (rawValue === undefined || rawValue === '') return;
  const val = String(rawValue);
  if (val.length < 24 || val !== val.trim()) {
    errors.push(`${envName} must be >= 24 printable ASCII characters without leading/trailing whitespace`);
    return;
  }
  for (let i = 0; i < val.length; i += 1) {
    const code = val.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      errors.push(`${envName} contains non-printable ASCII characters`);
      return;
    }
  }
}

function checkNonProdOidcTrust(env, forbiddenProdProjectIds, errors) {
  const rawOidcEnv = String(env.GETSTUDY_OIDC_ALLOWED_ENVIRONMENT || '').trim();
  const brokerOidcEnv = String(env.GETSTUDY_INDEXER_BROKER_OIDC_ENVIRONMENT || '').trim();
  for (const [envKey, rawVal] of [
    ['GETSTUDY_OIDC_ALLOWED_ENVIRONMENT', rawOidcEnv],
    ['GETSTUDY_INDEXER_BROKER_OIDC_ENVIRONMENT', brokerOidcEnv],
  ]) {
    if (!rawVal) continue;
    const tokens = rawVal.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (tokens.length === 0) {
      errors.push(`${envKey} must not be empty/malformed in CI/staging/preview`);
    } else {
      for (const token of tokens) {
        if (!ALLOWED_NON_PROD_OIDC_ENVIRONMENTS.has(token)) {
          errors.push(`${envKey} contains disallowed value (${token}) in CI/staging/preview`);
        }
      }
    }
  }
  for (const [pidKey, rawProjectIds] of [
    ['GETSTUDY_OIDC_ALLOWED_PROJECT_IDS', String(env.GETSTUDY_OIDC_ALLOWED_PROJECT_IDS || '').trim()],
    ['GETSTUDY_INDEXER_BROKER_OIDC_PROJECT_IDS', String(env.GETSTUDY_INDEXER_BROKER_OIDC_PROJECT_IDS || '').trim()],
    ['WORKFLOW_VERCEL_PROJECT', String(env.WORKFLOW_VERCEL_PROJECT || '').trim()],
  ]) {
    if (!rawProjectIds) continue;
    for (const pid of rawProjectIds.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (forbiddenProdProjectIds.has(pid)) {
        errors.push(`${pidKey} includes forbidden production project ID (${pid})`);
      }
    }
  }
  const workflowVercelEnv = String(env.WORKFLOW_VERCEL_ENV || '').trim().toLowerCase();
  if (workflowVercelEnv === 'production') {
    errors.push('WORKFLOW_VERCEL_ENV must not be production in CI/staging/preview');
  }
}

function checkCrossServiceNonProdEndpoints(env, forbiddenProdHosts, errors, { allowLoopbackRemote = false } = {}) {
  checkNonProdEndpointUrl('GETSTUDY_LOCAL_EMBEDDINGS_URL', env.GETSTUDY_LOCAL_EMBEDDINGS_URL, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_REMOTE_EMBEDDINGS_URL', env.GETSTUDY_REMOTE_EMBEDDINGS_URL, forbiddenProdHosts, errors, { allowLoopback: allowLoopbackRemote });
  checkAllowedHostsList('GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS', env.GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_EMBEDDINGS_SERVICE_URL', env.GETSTUDY_EMBEDDINGS_SERVICE_URL, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_PDF_INDEXER_URL', env.GETSTUDY_PDF_INDEXER_URL, forbiddenProdHosts, errors, { allowLoopback: allowLoopbackRemote });
  checkAllowedHostsList('GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS', env.GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_INDEXER_BROKER_URL', env.GETSTUDY_INDEXER_BROKER_URL, forbiddenProdHosts, errors, { allowLoopback: allowLoopbackRemote });
  checkAllowedHostsList('GETSTUDY_INDEXER_BROKER_ALLOWED_HOSTS', env.GETSTUDY_INDEXER_BROKER_ALLOWED_HOSTS, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_PDF_PARSER_URL', env.GETSTUDY_PDF_PARSER_URL, forbiddenProdHosts, errors, { allowLoopback: allowLoopbackRemote });
  checkAllowedHostsList('GETSTUDY_PDF_PARSER_ALLOWED_HOSTS', env.GETSTUDY_PDF_PARSER_ALLOWED_HOSTS, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_SCI_SANDBOX_URL', env.GETSTUDY_SCI_SANDBOX_URL, forbiddenProdHosts, errors, { allowLoopback: allowLoopbackRemote });
  checkAllowedHostsList('GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS', env.GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS, forbiddenProdHosts, errors);
  checkNonProdEndpointUrl('GETSTUDY_OIDC_ALLOWED_ISSUER', env.GETSTUDY_OIDC_ALLOWED_ISSUER, forbiddenProdHosts, errors, { allowLoopback: allowLoopbackRemote });
  checkNonProdEndpointUrl('GETSTUDY_CROP_URL', env.GETSTUDY_CROP_URL, forbiddenProdHosts, errors);
  for (const tokenKey of STAGING_SERVICE_TOKEN_KEYS) {
    checkServiceTokenFormat(tokenKey, env[tokenKey], errors);
  }
}

export function evaluateStagingIsolation(env = process.env, options = {}) {
  const mode = options.mode || 'vercel-build';
  const errors = [];
  const warnings = [];

  const forbiddenProdRefs = parseCsvSet(
    env.GETSTUDY_FORBIDDEN_PROD_PROJECT_REFS,
    DEFAULT_FORBIDDEN_PROD_PROJECT_REFS,
  );
  const forbiddenProdProjectIds = parseCsvSet(
    env.GETSTUDY_FORBIDDEN_PROD_PROJECT_IDS,
    DEFAULT_FORBIDDEN_PROD_PROJECT_IDS,
  );
  const forbiddenProdHosts = parseCsvSet(
    env.GETSTUDY_FORBIDDEN_PROD_HOSTS,
    DEFAULT_FORBIDDEN_PROD_HOSTS,
  );

  const vercelEnv = String(env.VERCEL_ENV || '').trim().toLowerCase();
  const gitBranch = String(env.VERCEL_GIT_COMMIT_REF || env.GITHUB_REF_NAME || '').trim();
  const isGithubActions = String(env.GITHUB_ACTIONS || '').trim().toLowerCase() === 'true';
  const isRcBranch = /^rc\//.test(gitBranch);

  const pubUrl = extractSupabaseProjectRef(env.NEXT_PUBLIC_SUPABASE_URL);
  const srvUrl = extractSupabaseProjectRef(env.SUPABASE_URL);

  // Inspect BOTH publishable and anon keys independently so an inherited prod ANON JWT is never shadowed (RC-GUARD-03).
  const publishableKey = inspectSupabaseKey(env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, 'anon');
  const anonKey = inspectSupabaseKey(env.NEXT_PUBLIC_SUPABASE_ANON_KEY, 'anon');
  const serviceKey = inspectSupabaseKey(env.SUPABASE_SERVICE_ROLE_KEY, 'service');
  const indexerKey = inspectSupabaseKey(env.SUPABASE_INDEXER_KEY, 'service');

  const expectedStagingRef = String(env.GETSTUDY_EXPECTED_STAGING_PROJECT_REF || '').trim().toLowerCase();
  const allowStagingAiEval = String(env.GETSTUDY_ALLOW_STAGING_AI_EVAL || '').trim() === '1';
  const hasOpenRouterKey = String(env.OPENROUTER_API_KEY || '').trim().length > 0;
  const aiTutorEnabled = String(env.GETSTUDY_AI_TUTOR_ENABLED || '').trim() === '1';
  const aiReleasePosture = String(env.GETSTUDY_AI_RELEASE_POSTURE || '').trim().toUpperCase();
  const aiEnvironment = String(env.GETSTUDY_AI_ENVIRONMENT || '').trim().toLowerCase();
  const workflowEnvironment = String(env.GETSTUDY_WORKFLOW_ENVIRONMENT || '').trim().toLowerCase();

  // Universal invariants across all modes:
  checkForbiddenArtifactCreds(env, errors);
  if (publishableKey.error) errors.push(`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ${publishableKey.error}`);
  if (anonKey.error) errors.push(`NEXT_PUBLIC_SUPABASE_ANON_KEY: ${anonKey.error}`);
  if (serviceKey.error) errors.push(`SUPABASE_SERVICE_ROLE_KEY: ${serviceKey.error}`);
  if (indexerKey.error) errors.push(`SUPABASE_INDEXER_KEY: ${indexerKey.error}`);

  const observedRefs = new Map();
  if (pubUrl.ref) observedRefs.set('NEXT_PUBLIC_SUPABASE_URL', pubUrl.ref);
  if (srvUrl.ref) observedRefs.set('SUPABASE_URL', srvUrl.ref);
  if (publishableKey.ref) observedRefs.set('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', publishableKey.ref);
  if (anonKey.ref) observedRefs.set('NEXT_PUBLIC_SUPABASE_ANON_KEY', anonKey.ref);
  if (serviceKey.ref) observedRefs.set('SUPABASE_SERVICE_ROLE_KEY', serviceKey.ref);
  if (indexerKey.ref) observedRefs.set('SUPABASE_INDEXER_KEY', indexerKey.ref);

  const uniqueRefs = new Set(observedRefs.values());
  if (uniqueRefs.size > 1) {
    const pairs = [...observedRefs.entries()].map(([k, v]) => `${k}=${v}`).join(', ');
    errors.push(`Cross-project Supabase credential mismatch detected: ${pairs}`);
  }

  const ALLOWED_RELEASE_POSTURES = new Set(['NO_GO', 'CANARY', 'GO']);
  if (aiReleasePosture && !ALLOWED_RELEASE_POSTURES.has(aiReleasePosture)) {
    errors.push(`GETSTUDY_AI_RELEASE_POSTURE has invalid value (${aiReleasePosture}); expected NO_GO, CANARY, or GO`);
  }

  // Production build mode: enforce 3-state Production AI NO_GO | CANARY | GO posture.
  if (mode === 'vercel-build' && vercelEnv === 'production') {
    if (pubUrl.present && pubUrl.error) errors.push(`NEXT_PUBLIC_SUPABASE_URL: ${pubUrl.error}`);
    if (srvUrl.present && srvUrl.error) errors.push(`SUPABASE_URL: ${srvUrl.error}`);
    if ((hasOpenRouterKey || aiTutorEnabled) && aiReleasePosture !== 'CANARY' && aiReleasePosture !== 'GO') {
      errors.push('Production AI NO_GO violation: OPENROUTER_API_KEY or GETSTUDY_AI_TUTOR_ENABLED is set without GETSTUDY_AI_RELEASE_POSTURE=CANARY or GO');
    }
    return { ok: errors.length === 0, mode, vercelEnv, gitBranch, observedRefs: Object.fromEntries(observedRefs), errors, warnings };
  }

  // GitHub Actions CI mode: local loopback Supabase only, zero prod refs/secrets/AI production environment.
  if (mode === 'ci' || (mode === 'vercel-build' && isGithubActions && vercelEnv !== 'preview')) {
    if (aiReleasePosture === 'GO') {
      errors.push('CI must not set GETSTUDY_AI_RELEASE_POSTURE=GO');
    }
    if (pubUrl.present && !pubUrl.isLoopback) {
      errors.push(`CI must not target non-loopback NEXT_PUBLIC_SUPABASE_URL (${pubUrl.host || pubUrl.error})`);
    }
    if (srvUrl.present && !srvUrl.isLoopback) {
      errors.push(`CI must not target non-loopback SUPABASE_URL (${srvUrl.host || srvUrl.error})`);
    }
    for (const [k, ref] of observedRefs.entries()) {
      if (forbiddenProdRefs.has(ref)) {
        errors.push(`CI references forbidden production project ref via ${k} (${ref})`);
      }
    }
    if (aiEnvironment === 'production') {
      errors.push('CI must not set GETSTUDY_AI_ENVIRONMENT=production');
    }
    if (workflowEnvironment === 'production') {
      errors.push('CI must not set GETSTUDY_WORKFLOW_ENVIRONMENT=production');
    }
    const wfTargetWorld = String(env.WORKFLOW_TARGET_WORLD || '').trim().toLowerCase();
    if (
      (wfTargetWorld === 'vercel' || wfTargetWorld === '@workflow/world-vercel') &&
      !String(env.VERCEL_DEPLOYMENT_ID || '').trim()
    ) {
      errors.push('CI must not set WORKFLOW_TARGET_WORLD=vercel/@workflow/world-vercel without VERCEL_DEPLOYMENT_ID');
    }
    checkNonProdOidcTrust(env, forbiddenProdProjectIds, errors);
    checkCrossServiceNonProdEndpoints(env, forbiddenProdHosts, errors, { allowLoopbackRemote: true });
    if (hasOpenRouterKey) {
      errors.push('CI must not have OPENROUTER_API_KEY configured');
    }
    return { ok: errors.length === 0, mode: mode === 'ci' ? 'ci' : 'ci-build', vercelEnv, gitBranch, observedRefs: Object.fromEntries(observedRefs), errors, warnings };
  }

  // Staging / Vercel Preview mode: strict fail-closed isolation.
  const enforceStrictStaging =
    mode === 'staging' ||
    vercelEnv === 'preview' ||
    String(env.GETSTUDY_STAGING_GUARD_ENFORCE || '').trim() === '1';

  if (enforceStrictStaging) {
    // Reject any forbidden production project ref anywhere in URLs or keys.
    for (const [k, ref] of observedRefs.entries()) {
      if (forbiddenProdRefs.has(ref)) {
        errors.push(`Staging/Preview targets forbidden production Supabase project ref via ${k} (${ref})`);
      }
    }

    // Reject GETSTUDY_AI_ENVIRONMENT=production, GETSTUDY_WORKFLOW_ENVIRONMENT=production, and GO posture on preview/staging.
    if (aiEnvironment === 'production') {
      errors.push('Staging/Preview must not set GETSTUDY_AI_ENVIRONMENT=production');
    }
    if (workflowEnvironment === 'production') {
      errors.push('Staging/Preview must not set GETSTUDY_WORKFLOW_ENVIRONMENT=production');
    }
    if (aiReleasePosture === 'GO') {
      errors.push('Staging/Preview must not set GETSTUDY_AI_RELEASE_POSTURE=GO (use NO_GO or CANARY)');
    }
    checkNonProdOidcTrust(env, forbiddenProdProjectIds, errors);

    // Require valid hosted HTTPS Supabase URL (never loopback) in staging/preview (RC-GUARD-03).
    if (!pubUrl.present) {
      errors.push('NEXT_PUBLIC_SUPABASE_URL is required for staging/preview');
    } else if (pubUrl.error) {
      errors.push(`NEXT_PUBLIC_SUPABASE_URL invalid for staging/preview: ${pubUrl.error}`);
    } else if (pubUrl.isLoopback) {
      errors.push('Staging/Preview NEXT_PUBLIC_SUPABASE_URL must target a hosted staging Supabase project, not loopback');
    }

    if (srvUrl.present) {
      if (srvUrl.error) {
        errors.push(`SUPABASE_URL invalid for staging/preview: ${srvUrl.error}`);
      } else if (srvUrl.isLoopback) {
        errors.push('Staging/Preview SUPABASE_URL must target a hosted staging Supabase project, not loopback');
      }
    }

    // Require explicit GETSTUDY_EXPECTED_STAGING_PROJECT_REF on rc/**, --staging, enforced runs,
    // AND always honor it whenever explicitly configured on any preview branch (RC-GUARD-03).
    const requireExplicitExpectedRef =
      mode === 'staging' ||
      isRcBranch ||
      String(env.GETSTUDY_STAGING_GUARD_ENFORCE || '').trim() === '1';

    if (requireExplicitExpectedRef || expectedStagingRef.length > 0) {
      if (!expectedStagingRef) {
        errors.push('GETSTUDY_EXPECTED_STAGING_PROJECT_REF must be explicitly set for staging / rc/** deployments');
      } else if (!PROJECT_REF_RE.test(expectedStagingRef)) {
        errors.push(`GETSTUDY_EXPECTED_STAGING_PROJECT_REF has invalid format (${expectedStagingRef})`);
      } else if (forbiddenProdRefs.has(expectedStagingRef)) {
        errors.push(`GETSTUDY_EXPECTED_STAGING_PROJECT_REF cannot be a forbidden production ref (${expectedStagingRef})`);
      } else {
        if (!pubUrl.ref || pubUrl.ref !== expectedStagingRef) {
          errors.push(
            `NEXT_PUBLIC_SUPABASE_URL ref (${pubUrl.ref || 'none'}) does not match GETSTUDY_EXPECTED_STAGING_PROJECT_REF (${expectedStagingRef})`,
          );
        }
        if (srvUrl.present && (!srvUrl.ref || srvUrl.ref !== expectedStagingRef)) {
          errors.push(
            `SUPABASE_URL ref (${srvUrl.ref || 'none'}) does not match GETSTUDY_EXPECTED_STAGING_PROJECT_REF (${expectedStagingRef})`,
          );
        }
        for (const [k, ref] of observedRefs.entries()) {
          if (ref !== expectedStagingRef) {
            errors.push(`${k} ref (${ref}) does not match GETSTUDY_EXPECTED_STAGING_PROJECT_REF (${expectedStagingRef})`);
          }
        }
      }
    }

    // Block production/paid OpenRouter credentials on staging unless explicitly authorized for bounded eval.
    if (hasOpenRouterKey && !allowStagingAiEval) {
      errors.push('OPENROUTER_API_KEY must not be present in staging/preview without GETSTUDY_ALLOW_STAGING_AI_EVAL=1');
    }
    if (aiTutorEnabled && !allowStagingAiEval) {
      errors.push('GETSTUDY_AI_TUTOR_ENABLED=1 must not be enabled in staging/preview without GETSTUDY_ALLOW_STAGING_AI_EVAL=1');
    }

    // Check ALL worker, embedding, PDF indexer/parser, scientific sandbox, crop, and reconciliation URLs + allowlists.
    checkCrossServiceNonProdEndpoints(env, forbiddenProdHosts, errors, { allowLoopbackRemote: false });
    const reconcileUrl = checkNonProdEndpointUrl(
      'GETSTUDY_RECONCILE_TARGET_URL',
      env.GETSTUDY_RECONCILE_TARGET_URL,
      forbiddenProdHosts,
      errors,
      { allowLoopback: false },
    );

    // In --staging mode, validate reconciliation scheduler credentials & SSO protection bypass for *.vercel.app.
    if (mode === 'staging') {
      const cronSecret = String(env.CRON_SECRET || '').trim();
      if (cronSecret.length < 16) {
        errors.push('CRON_SECRET (>= 16 chars) is required for staging reconciliation validation');
      }
      if (!serviceKey.present) {
        errors.push('SUPABASE_SERVICE_ROLE_KEY is required for staging reconciliation & server routes');
      }
      if (reconcileUrl && reconcileUrl.hostname.toLowerCase().endsWith('.vercel.app')) {
        const bypassSecret = String(env.VERCEL_AUTOMATION_BYPASS_SECRET || '').trim();
        if (bypassSecret.length < 16) {
          errors.push(
            'VERCEL_AUTOMATION_BYPASS_SECRET (>= 16 chars) is required to reach SSO-protected Vercel Preview reconciliation endpoints without disabling Deployment Protection',
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    mode,
    vercelEnv: vercelEnv || 'local',
    gitBranch: gitBranch || null,
    expectedStagingRef: expectedStagingRef || null,
    observedRefs: Object.fromEntries(observedRefs),
    errors,
    warnings,
  };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const mode = args.has('--staging') ? 'staging' : args.has('--ci') ? 'ci' : 'vercel-build';
  const result = evaluateStagingIsolation(process.env, { mode });
  if (!result.ok) {
    console.error('STAGING_ISOLATION_GUARD_FAILED:', JSON.stringify(result, null, 2));
    process.exit(1);
  }
  if (args.has('--verbose') || mode === 'staging') {
    console.log('STAGING_ISOLATION_GUARD_OK:', JSON.stringify(result, null, 2));
  }
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('check-staging-isolation.mjs')
) {
  main();
}

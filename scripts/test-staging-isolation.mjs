import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FORBIDDEN_PROD_PROJECT_REFS,
  evaluateStagingIsolation,
  extractSupabaseProjectRef,
  inspectSupabaseKey,
} from './check-staging-isolation.mjs';
import {
  EXPECTED_ONLINE_INDEXES,
  extractNormalizedIndexKeys,
  selectExpectedIndexesForMode,
  validateIndexCatalogRow,
  validateRemoteDatabaseUrl,
  verifyOnlineIndexes,
} from './verify-online-indexes.mjs';

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

const PROD_REF = DEFAULT_FORBIDDEN_PROD_PROJECT_REFS[0];
const STAGING_REF = 'abcdefghijklmnopqrst';
const OTHER_REF = 'zyxwvutsrqponmlkjihg';

test('extractSupabaseProjectRef and inspectSupabaseKey detect refs, loopback, and role swaps', () => {
  assert.deepEqual(extractSupabaseProjectRef(`https://${STAGING_REF}.supabase.co`), {
    present: true,
    ref: STAGING_REF,
    host: `${STAGING_REF}.supabase.co`,
    isLoopback: false,
    error: null,
  });
  assert.equal(extractSupabaseProjectRef('http://127.0.0.1:55421').isLoopback, true);
  assert.equal(extractSupabaseProjectRef(`http://${STAGING_REF}.supabase.co`).error, 'non_https_remote_url');
  assert.equal(inspectSupabaseKey('sb_secret_xyz', 'anon').error, 'secret_key_used_as_publishable_key');
  assert.equal(inspectSupabaseKey('sb_publishable_xyz', 'service').error, 'publishable_key_used_as_service_key');
  assert.equal(
    inspectSupabaseKey(makeJwt({ ref: STAGING_REF, role: 'service_role' }), 'anon').error,
    'unexpected_jwt_role_for_anon:service_role',
  );
});

test('Vercel Preview / rc/** build fails closed on inherited prod ref, loopback URLs, or missing expected ref (RC-GUARD-03)', () => {
  const inheritedProd = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'rc/master-plan-v4.1',
      NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_prod',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(inheritedProd.ok, false);
  assert.ok(inheritedProd.errors.some((e) => e.includes('forbidden production Supabase project ref')));
  assert.ok(inheritedProd.errors.some((e) => e.includes('GETSTUDY_EXPECTED_STAGING_PROJECT_REF')));

  // Loopback bypass rejected on Preview / rc/** even when expected ref is set
  const previewLoopback = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'rc/master-plan-v4.1',
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(previewLoopback.ok, false);
  assert.ok(previewLoopback.errors.some((e) => e.includes('not loopback')));

  // Configured expected ref is enforced even on non-rc/** preview branches
  const nonRcMismatch = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'feat/some-branch',
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${OTHER_REF}.supabase.co`,
    },
    { mode: 'vercel-build' },
  );
  assert.equal(nonRcMismatch.ok, false);
  assert.ok(nonRcMismatch.errors.some((e) => e.includes('does not match GETSTUDY_EXPECTED_STAGING_PROJECT_REF')));

  // Shadowed NEXT_PUBLIC_SUPABASE_ANON_KEY with prod ref is caught even when NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is set
  const shadowedAnon = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'rc/master-plan-v4.1',
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_staging',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: makeJwt({ ref: PROD_REF, role: 'anon' }),
    },
    { mode: 'vercel-build' },
  );
  assert.equal(shadowedAnon.ok, false);
  assert.ok(shadowedAnon.errors.some((e) => e.includes('Cross-project Supabase credential mismatch')));
  assert.ok(shadowedAnon.errors.some((e) => e.includes('forbidden production Supabase project ref')));
});

test('Staging mode checks all worker/remote/crop URLs, AI environment override, loopback SUPABASE_URL, and bypass secret (RC-GUARD-03)', () => {
  const clean = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'rc/master-plan-v4.1',
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: makeJwt({ ref: STAGING_REF, role: 'anon' }),
      SUPABASE_SERVICE_ROLE_KEY: makeJwt({ ref: STAGING_REF, role: 'service_role' }),
      CRON_SECRET: 'staging-cron-secret-0123456789',
      GETSTUDY_AI_ENVIRONMENT: 'staging',
      GETSTUDY_EMBEDDINGS_SERVICE_URL: 'https://embed-staging.example.internal',
      GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://embed-staging.example.internal/embed',
      GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'embed-staging.example.internal',
      GETSTUDY_CROP_URL: 'https://crop-staging.example.internal/crop',
      GETSTUDY_RECONCILE_TARGET_URL: 'https://getstudy-rc-preview.vercel.app/api/ops/reconcile-ai-ledger',
      VERCEL_AUTOMATION_BYPASS_SECRET: 'vercel-bypass-secret-0123456789',
    },
    { mode: 'staging' },
  );
  assert.equal(clean.ok, true, JSON.stringify(clean.errors));

  const badWorkerAndAiEnv = evaluateStagingIsolation(
    {
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      SUPABASE_URL: 'http://127.0.0.1:55421',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_staging',
      CRON_SECRET: 'staging-cron-secret-0123456789',
      GETSTUDY_AI_ENVIRONMENT: 'production',
      GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://getstudy-app-xi.vercel.app/embed',
      GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'getstudy-app-xi.vercel.app',
      GETSTUDY_CROP_URL: 'https://getstudy-app-nas-9c1f.vercel.app/crop',
      GETSTUDY_RECONCILE_TARGET_URL: 'https://getstudy-app-xi.vercel.app/api/ops/reconcile-ai-ledger',
      OPENROUTER_API_KEY: 'sk-or-prod-should-not-be-here',
    },
    { mode: 'staging' },
  );
  assert.equal(badWorkerAndAiEnv.ok, false);
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('SUPABASE_URL must target a hosted staging')));
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('GETSTUDY_AI_ENVIRONMENT=production')));
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('GETSTUDY_REMOTE_EMBEDDINGS_URL')));
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS')));
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('GETSTUDY_CROP_URL')));
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('OPENROUTER_API_KEY')));
  assert.ok(badWorkerAndAiEnv.errors.some((e) => e.includes('VERCEL_AUTOMATION_BYPASS_SECRET')));
});

test('CI mode rejects non-loopback URLs, OpenRouter keys, and GETSTUDY_AI_ENVIRONMENT=production; Production build enforces AI NO_GO', () => {
  const ciBad = evaluateStagingIsolation(
    {
      GITHUB_ACTIONS: 'true',
      NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
      GETSTUDY_AI_ENVIRONMENT: 'production',
      OPENROUTER_API_KEY: 'sk-or-leak',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(ciBad.ok, false);
  assert.ok(ciBad.errors.some((e) => e.includes('non-loopback')));
  assert.ok(ciBad.errors.some((e) => e.includes('GETSTUDY_AI_ENVIRONMENT=production')));
  assert.ok(ciBad.errors.some((e) => e.includes('OPENROUTER_API_KEY')));

  const ciGood = evaluateStagingIsolation(
    {
      GITHUB_ACTIONS: 'true',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_local',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(ciGood.ok, true, JSON.stringify(ciGood.errors));

  const prodNoGo = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
      OPENROUTER_API_KEY: 'sk-or-live',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(prodNoGo.ok, false);
  assert.ok(prodNoGo.errors.some((e) => e.includes('Production AI NO_GO violation')));
});

test('Cross-service staging isolation rejects prod indexer/parser/sandbox URLs, workflow prod env, OIDC prod trust, and artifact publish tokens (A0-GUARD)', () => {
  const cleanCrossService = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'rc/v83-a1',
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: makeJwt({ ref: STAGING_REF, role: 'service_role' }),
      CRON_SECRET: 'staging-cron-secret-0123456789',
      GETSTUDY_AI_ENVIRONMENT: 'staging',
      GETSTUDY_WORKFLOW_ENVIRONMENT: 'staging',
      GETSTUDY_PDF_INDEXER_URL: 'https://pdf-indexer-staging.example.internal',
      GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS: 'pdf-indexer-staging.example.internal',
      GETSTUDY_PDF_PARSER_URL: 'https://pdf-parser-staging.example.internal',
      GETSTUDY_PDF_PARSER_ALLOWED_HOSTS: 'pdf-parser-staging.example.internal',
      GETSTUDY_SCI_SANDBOX_URL: 'https://sci-sandbox-staging.example.internal',
      GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'sci-sandbox-staging.example.internal',
      GETSTUDY_OIDC_ALLOWED_ENVIRONMENT: 'preview',
      GETSTUDY_OIDC_ALLOWED_PROJECT_IDS: 'prj_staging_1234567890abcdef',
    },
    { mode: 'staging' },
  );
  assert.equal(cleanCrossService.ok, true, JSON.stringify(cleanCrossService.errors));

  const leakyCrossService = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'rc/v83-a1',
      GETSTUDY_EXPECTED_STAGING_PROJECT_REF: STAGING_REF,
      NEXT_PUBLIC_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_staging',
      CRON_SECRET: 'staging-cron-secret-0123456789',
      GETSTUDY_WORKFLOW_ENVIRONMENT: 'production',
      GETSTUDY_PDF_INDEXER_URL: 'https://getstudy-app-xi.vercel.app/internal/process-job',
      GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS: 'getstudy-app-xi.vercel.app',
      GETSTUDY_PDF_PARSER_URL: 'http://127.0.0.1:8092/parse',
      GETSTUDY_PDF_PARSER_ALLOWED_HOSTS: 'getstudy-app-nas-9c1f.vercel.app',
      GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-app-xi.vercel.app/internal/verify',
      GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-app-xi.vercel.app',
      GETSTUDY_OIDC_ALLOWED_ENVIRONMENT: 'production',
      GETSTUDY_OIDC_ALLOWED_PROJECT_IDS: 'prj_0TWdvJZh2o741Y8ja27psDxBRx77',
      GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN: 'ghp_should_never_be_in_vercel_preview',
      GETSTUDY_PDF_INDEXER_TOKEN: 'short',
    },
    { mode: 'staging' },
  );
  assert.equal(leakyCrossService.ok, false);
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_WORKFLOW_ENVIRONMENT=production')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_PDF_INDEXER_URL')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_PDF_PARSER_URL')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_PDF_PARSER_ALLOWED_HOSTS')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_SCI_SANDBOX_URL')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_OIDC_ALLOWED_ENVIRONMENT')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_OIDC_ALLOWED_PROJECT_IDS')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN')));
  assert.ok(leakyCrossService.errors.some((e) => e.includes('GETSTUDY_PDF_INDEXER_TOKEN')));

  // Production web builds must also reject artifact publishing credentials
  const prodArtifactLeak = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
      GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN: 'ghp_leak_into_prod_web',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(prodArtifactLeak.ok, false);
  assert.ok(prodArtifactLeak.errors.some((e) => e.includes('GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN')));

  // CI mode also rejects workflow production env, OIDC bypasses, prod service URLs/hosts, weak repo tokens, and artifact publish tokens
  const ciCrossLeak = evaluateStagingIsolation(
    {
      GITHUB_ACTIONS: 'true',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
      GETSTUDY_WORKFLOW_ENVIRONMENT: 'production',
      GETSTUDY_OIDC_ALLOWED_ENVIRONMENT: 'preview,production',
      GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN: 'ghp_leak_into_ci_web',
      GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://getstudy-app-xi.vercel.app/embed',
      GETSTUDY_PDF_INDEXER_URL: 'https://getstudy-app-xi.vercel.app/internal/process-job',
      GETSTUDY_PDF_PARSER_ALLOWED_HOSTS: 'getstudy-app-nas-9c1f.vercel.app',
      GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-app-xi.vercel.app/internal/verify',
      GETSTUDY_EMBEDDINGS_TOKEN: 'too-short',
      GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: 'too-short',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(ciCrossLeak.ok, false);
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_WORKFLOW_ENVIRONMENT=production')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_OIDC_ALLOWED_ENVIRONMENT')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_ONNX_ARTIFACT_PUBLISH_TOKEN')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_REMOTE_EMBEDDINGS_URL')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_PDF_INDEXER_URL')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_PDF_PARSER_ALLOWED_HOSTS')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_SCI_SANDBOX_URL')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_EMBEDDINGS_TOKEN')));
  assert.ok(ciCrossLeak.errors.some((e) => e.includes('GETSTUDY_REMOTE_EMBEDDINGS_TOKEN')));

  // Wildcard / all values in GETSTUDY_OIDC_ALLOWED_ENVIRONMENT are rejected fail-closed
  for (const badOidc of ['*', 'all', 'preview,production', 'preview,*']) {
    const res = evaluateStagingIsolation(
      {
        GITHUB_ACTIONS: 'true',
        NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
        GETSTUDY_OIDC_ALLOWED_ENVIRONMENT: badOidc,
      },
      { mode: 'ci' },
    );
    assert.equal(res.ok, false, `expected ${badOidc} to be rejected`);
    assert.ok(res.errors.some((e) => e.includes('GETSTUDY_OIDC_ALLOWED_ENVIRONMENT')));
  }
});

test('verify-online-indexes supports pre-drop 9-index selection, refuses --remote fallback, requires TLS, and validates full index definitions (RC-GUARD-01, RC-GUARD-02)', () => {
  // RC-GUARD-02: --pre-drop checks only the 9 pre-existing-table indexes (excludes 2 new-table active_index_leases indexes)
  const preDropList = selectExpectedIndexesForMode(true);
  const postMigList = selectExpectedIndexesForMode(false);
  assert.equal(preDropList.length, 9);
  assert.equal(postMigList.length, 11);
  assert.equal(preDropList.some((i) => i.table === 'active_index_leases'), false);
  assert.equal(postMigList.filter((i) => i.table === 'active_index_leases').length, 2);

  // RC-GUARD-01: --remote refuses implicit fallback to local Docker; remote URLs must require TLS
  assert.throws(
    () => verifyOnlineIndexes(undefined, { remote: true, databaseUrl: '' }),
    /refusing local Docker fallback/i,
  );
  assert.throws(
    () => validateRemoteDatabaseUrl('postgresql://postgres:secret@db.staging.supabase.co:5432/postgres'),
    /sslmode=require/i,
  );
  const okRemote = validateRemoteDatabaseUrl(
    'postgresql://postgres:secret@db.staging.supabase.co:5432/postgres?sslmode=require',
  );
  assert.equal(okRemote.host, 'db.staging.supabase.co');

  const sweepSpec = EXPECTED_ONLINE_INDEXES.find((i) => i.index === 'course_ai_ledger_stale_sweep_idx');
  const trgmSpec = EXPECTED_ONLINE_INDEXES.find((i) => i.index === 'documents_title_trgm_idx');
  assert.ok(sweepSpec && trgmSpec);

  const validSweep = {
    schema: 'course_ai',
    table: 'ledger_attempts',
    index: 'course_ai_ledger_stale_sweep_idx',
    method: 'btree',
    indisunique: false,
    indisvalid: true,
    indisready: true,
    predicate: "(dispatch_state = ANY (ARRAY['reserved'::text, 'sending'::text, 'uncertain_quarantined'::text]))",
    indexdef:
      "CREATE INDEX course_ai_ledger_stale_sweep_idx ON course_ai.ledger_attempts USING btree (dispatch_state, updated_at) WHERE (dispatch_state = ANY (ARRAY['reserved'::text, 'sending'::text, 'uncertain_quarantined'::text]))",
  };
  assert.deepEqual(validateIndexCatalogRow(sweepSpec, validSweep), []);

  const wrongOrder = validateIndexCatalogRow(sweepSpec, {
    ...validSweep,
    indexdef: validSweep.indexdef.replace('(dispatch_state, updated_at)', '(updated_at, dispatch_state)'),
  });
  assert.ok(wrongOrder.some((e) => e.includes('key/expression definition mismatch')));

  const wrongPred = validateIndexCatalogRow(sweepSpec, { ...validSweep, predicate: null });
  assert.ok(wrongPred.some((e) => e.includes('predicate mismatch')));

  const invalidRow = validateIndexCatalogRow(sweepSpec, { ...validSweep, indisvalid: false });
  assert.ok(invalidRow.some((e) => e.includes('NOT valid/ready')));

  const validTrgm = {
    schema: 'public',
    table: 'documents',
    index: 'documents_title_trgm_idx',
    method: 'gin',
    indisunique: false,
    indisvalid: true,
    indisready: true,
    predicate: null,
    indexdef: 'CREATE INDEX documents_title_trgm_idx ON public.documents USING gin (lower(title) extensions.gin_trgm_ops)',
  };
  assert.deepEqual(validateIndexCatalogRow(trgmSpec, validTrgm), []);
  assert.deepEqual(extractNormalizedIndexKeys(validTrgm.indexdef), ['lower(title) gin_trgm_ops']);

  const wrongMethod = validateIndexCatalogRow(trgmSpec, { ...validTrgm, method: 'btree' });
  assert.ok(wrongMethod.some((e) => e.includes('uses access method btree, expected gin')));
});

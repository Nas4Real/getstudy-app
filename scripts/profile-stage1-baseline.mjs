import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright/test';
import {
  execTargetPsqlSync,
  readVerifiedSupabaseStatus,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

/**
 * Reproducible Stage 1 (Slice 1.2) local baseline profiling harness.
 * Uses strictly synthetic tenant data, zero PII, rolled-back EXPLAIN ANALYZE
 * transactions, and targets only the verified local/disposable Supabase instance.
 */
const target = resolveLocalTestTarget();
if (target.projectId === 'GetStudy' && process.env.GETSTUDY_ALLOW_DEV_PROFILE !== '1') {
  throw new Error(
    'Refusing to mutate persistent dev Supabase project "GetStudy". Target an isolated disposable project via GETSTUDY_TEST_PROJECT_ID (or set GETSTUDY_ALLOW_DEV_PROFILE=1).',
  );
}
const { status } = readVerifiedSupabaseStatus();
const apiUrl = target.apiUrl;
const appUrl = target.appUrl;
const publishableKey = status.PUBLISHABLE_KEY || status.ANON_KEY;
const serviceKey = status.SERVICE_ROLE_KEY || status.SECRET_KEY;

if (!publishableKey || !serviceKey) {
  throw new Error('Missing Supabase keys from verified local status');
}

const admin = createClient(apiUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarize(values) {
  if (!values.length) return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  return {
    count: values.length,
    meanMs: Math.round(mean * 100) / 100,
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    p99Ms: percentile(values, 99),
    maxMs: Math.round(Math.max(...values) * 100) / 100,
  };
}

function measureNextBundleSizes() {
  const staticChunksDir = path.join(process.cwd(), '.next', 'static', 'chunks');
  if (!existsSync(staticChunksDir)) {
    return { available: false, totalRawBytes: 0, totalGzipBytes: 0, chunkCount: 0, topChunks: [] };
  }
  const chunks = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith('.js') || entry.endsWith('.css')) {
        const buf = readFileSync(full);
        const gz = gzipSync(buf, { level: 9 });
        chunks.push({
          file: path.relative(path.join(process.cwd(), '.next', 'static'), full).replaceAll('\\', '/'),
          ext: path.extname(entry),
          rawBytes: buf.byteLength,
          gzipBytes: gz.byteLength,
        });
      }
    }
  }
  walk(staticChunksDir);
  const jsChunks = chunks.filter((c) => c.ext === '.js');
  const cssChunks = chunks.filter((c) => c.ext === '.css');
  jsChunks.sort((a, b) => b.gzipBytes - a.gzipBytes);
  return {
    available: true,
    jsChunkCount: jsChunks.length,
    jsTotalRawBytes: jsChunks.reduce((s, c) => s + c.rawBytes, 0),
    jsTotalGzipBytes: jsChunks.reduce((s, c) => s + c.gzipBytes, 0),
    cssChunkCount: cssChunks.length,
    cssTotalRawBytes: cssChunks.reduce((s, c) => s + c.rawBytes, 0),
    cssTotalGzipBytes: cssChunks.reduce((s, c) => s + c.gzipBytes, 0),
    topJsChunks: jsChunks.slice(0, 10),
  };
}

async function seedSyntheticAccount() {
  const email = `perf-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const { data: created, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !created?.user) throw error ?? new Error('createUser failed');
  const cookies = new Map();
  const client = createServerClient(apiUrl, publishableKey, {
    cookies: {
      getAll: () => [...cookies].map(([name, value]) => ({ name, value })),
      setAll(values) {
        for (const { name, value } of values) {
          if (value) cookies.set(name, value);
          else cookies.delete(name);
        }
      },
    },
  });
  const signIn = await client.auth.signInWithPassword({ email, password });
  if (signIn.error) throw signIn.error;
  const cookieHeader = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  return { user: created.user, email, password, client, cookieHeader };
}

async function profileLedgerContention(userId) {
  // Seed a minimal synthetic active config + endpoint + budget policy in course_ai for local burst test
  const endpointId = `perf-ep-${randomUUID().slice(0, 8)}`;
  const periodKey = '2026-12';
  const setupSql = `
    insert into course_ai.endpoint_approvals (
      endpoint_id, provider, model_revision, modality, capability_class, region, retention_policy,
      zdr_enforced, allow_data_collection, input_nano_usd_per_token, output_nano_usd_per_token,
      max_rpm, max_tpm, max_concurrency, approval_status, private_data_approved,
      approved_by, approved_at, expires_at
    )
    values (
      '${endpointId}', 'perf-mock', 'perf-model-v1', 'text', 'routine_tutor', 'eu', 'zero_retention',
      true, false, 100, 200,
      10000, 10000000, 100, 'approved', true,
      'perf-harness', now(), now() + interval '30 days'
    )
    on conflict (endpoint_id) do nothing;

    insert into course_ai.budget_policies (
      period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
      default_account_cap_micro_usd, active, approved_by, approved_at,
      runtime_environment, account_rpm, account_tpm, account_concurrency,
      provider_rpm, provider_tpm, provider_concurrency,
      global_rpm, global_tpm, global_concurrency
    )
    values (
      '${periodKey}', 50000000000, 40000000000, 10000000000, 5000000000, true, 'perf-harness', now(),
      'local', 10000, 10000000, 100, 10000, 10000000, 100, 10000, 10000000, 100
    )
    on conflict (period_key) where active do update
      set global_cap_micro_usd = excluded.global_cap_micro_usd,
          student_pool_micro_usd = excluded.student_pool_micro_usd,
          shared_pool_micro_usd = excluded.shared_pool_micro_usd,
          default_account_cap_micro_usd = excluded.default_account_cap_micro_usd,
          runtime_environment = 'local',
          account_rpm = 10000, account_tpm = 10000000, account_concurrency = 100,
          provider_rpm = 10000, provider_tpm = 10000000, provider_concurrency = 100,
          global_rpm = 10000, global_tpm = 10000000, global_concurrency = 100;

    with cfg as (select jsonb_build_object(
      'schemaVersion', 'ai-studio-config-v1',
      'routing', jsonb_build_object('routineTutorEndpointId', '${endpointId}', 'routineTutorBackupEndpointId', null),
      'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
      'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
      'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
      'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
      'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
    ) as body)
    insert into course_ai.config_revisions(
      environment, version_number, status, config_json, config_sha256,
      validation_passed, created_by, updated_by, published_by, published_at
    )
    select 'local', 1, 'published', body, encode(sha256(convert_to(body::text, 'UTF8')), 'hex'), true,
      gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now() from cfg;

    update course_ai.active_configs
       set generation = 1,
           active_revision_id = (select revision_id from course_ai.config_revisions where environment = 'local' order by version_number desc limit 1)
     where environment = 'local';

    update course_ai.config_revisions r
       set evaluated_generation = 0,
           passing_report_sha256 = repeat('f', 64),
           evaluated_binding = course_ai.review_binding(r, 0)
     where environment = 'local';

    update course_ai.emergency_controls
       set disabled = false
     where control_key in ('global_ai_disabled', 'external_inference_disabled');
  `;
  try {
    execTargetPsqlSync(target, { command: setupSql, flags: ['-v', 'ON_ERROR_STOP=1'], timeout: 20_000 });
  } catch (err) {
    return { skipped: true, reason: `ledger_seed_schema_mismatch: ${err instanceof Error ? err.message.slice(0, 120) : 'error'}` };
  }

  const runId = randomUUID();
  const payloadHash = createHash('sha256').update('synthetic-perf-payload').digest('hex');

  async function oneAttempt(tag) {
    const t0 = performance.now();
    const res = await admin.rpc('course_ai_reserve_attempt', {
      p_user_id: userId,
      p_run_id: runId,
      p_job_id: null,
      p_endpoint_id: endpointId,
      p_capability: 'tutor',
      p_quota_group: 'student_pool',
      p_period_key: periodKey,
      p_payload_sha256: payloadHash,
      p_idempotency_key: `perf-${tag}-${randomUUID()}`,
      p_est_input_tokens: 500,
      p_est_output_tokens: 300,
    });
    const reserveMs = performance.now() - t0;
    const obj = res.data;
    const attemptId = obj && typeof obj === 'object' ? (obj.attemptId || obj.attempt_id) : null;
    if (res.error || !attemptId) {
      return { ok: false, reserveMs, claimMs: 0, settleMs: 0, err: res.error?.message || obj?.error || 'reserve_failed' };
    }
    const t1 = performance.now();
    const claim = await admin.rpc('course_ai_claim_dispatch', {
      p_attempt_id: attemptId,
      p_user_id: userId,
    });
    const claimMs = performance.now() - t1;
    if (claim.error || (claim.data && claim.data.error)) {
      return { ok: false, reserveMs, claimMs, settleMs: 0, err: claim.error?.message || claim.data?.error || 'claim_failed' };
    }
    const t2 = performance.now();
    const settle = await admin.rpc('course_ai_settle_attempt', {
      p_attempt_id: attemptId,
      p_receipt_id: `gen-${randomUUID().slice(0, 12)}`,
      p_input_tokens: 480,
      p_output_tokens: 210,
      p_outcome: 'settled',
      p_http_status: 200,
      p_retry_after_sec: null,
    });
    const settleMs = performance.now() - t2;
    return {
      ok: !settle.error && !(settle.data && settle.data.error),
      reserveMs,
      claimMs,
      settleMs,
      err: settle.error?.message || settle.data?.error || null,
    };
  }

  // Sequential baseline (15 attempts)
  const seqResults = [];
  for (let i = 0; i < 15; i += 1) {
    seqResults.push(await oneAttempt(`seq-${i}`));
  }

  // Concurrency bursts: 10, 25, 50 simultaneous PostgREST connections contending on global lock (7151221, 1)
  const bursts = {};
  for (const concurrency of [10, 25, 50]) {
    const wallStart = performance.now();
    const res = await Promise.all(
      Array.from({ length: concurrency }, (_, idx) => oneAttempt(`b${concurrency}-${idx}`)),
    );
    const wallMs = Math.max(1, performance.now() - wallStart);
    const okCount = res.filter((r) => r.ok).length;
    bursts[`c${concurrency}`] = {
      concurrency,
      okCount,
      errorCount: concurrency - okCount,
      firstError: res.find((r) => !r.ok)?.err ?? null,
      wallMs: Math.round(wallMs * 100) / 100,
      throughputOpsPerSec: Math.round(((okCount * 3 * 1000) / wallMs) * 100) / 100,
      reserve: summarize(res.map((r) => r.reserveMs)),
      claim: summarize(res.map((r) => r.claimMs)),
      settle: summarize(res.map((r) => r.settleMs)),
    };
  }

  return {
    skipped: false,
    sequential: {
      okCount: seqResults.filter((r) => r.ok).length,
      errorCount: seqResults.filter((r) => !r.ok).length,
      firstError: seqResults.find((r) => !r.ok)?.err ?? null,
      reserve: summarize(seqResults.map((r) => r.reserveMs)),
      claim: summarize(seqResults.map((r) => r.claimMs)),
      settle: summarize(seqResults.map((r) => r.settleMs)),
    },
    bursts,
  };
}

function profileSqlPlans(userId, docId) {
  // Always execute EXPLAIN ANALYZE inside a ROLLED-BACK transaction on synthetic tenant data (H25)
  const explainSql = `
    BEGIN;
    SET LOCAL role = 'authenticated';
    SELECT set_config('request.jwt.claims', json_build_object('sub', '${userId}', 'is_anonymous', false)::text, true);
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT * FROM public.search_assistant_passages_scored(
      p_query => 'cauchy convergence'::text,
      p_document_id => '${docId}'::uuid,
      p_limit => 20
    );
    ROLLBACK;
  `;
  const raw = execTargetPsqlSync(target, { command: explainSql, flags: ['-AtX'], timeout: 20_000 });
  const jsonStart = raw.indexOf('[');
  const jsonEnd = raw.lastIndexOf(']');
  if (jsonStart < 0 || jsonEnd < 0) return { executionTimeMs: null, planningTimeMs: null, nodeType: 'unknown' };
  const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
  const root = parsed[0];
  return {
    planningTimeMs: root?.['Planning Time'] ?? null,
    executionTimeMs: root?.['Execution Time'] ?? null,
    rootNodeType: root?.Plan?.['Node Type'] ?? 'unknown',
    sharedHitBlocks: root?.Plan?.['Shared Hit Blocks'] ?? 0,
    sharedReadBlocks: root?.Plan?.['Shared Read Blocks'] ?? 0,
  };
}

async function profileAskHops(account) {
  // Upload one synthetic document + seed 5 synthetic passages
  const docRow = (
    await account.client
      .from('documents')
      .insert({ title: 'Analyse Synthetic', file_name: 'analyse-perf.pdf', category: 'course_notes' })
      .select('id,storage_path')
      .single()
  ).data;
  if (!docRow) throw new Error('Failed to insert synthetic document');
  await account.client.storage
    .from('study-documents')
    .upload(docRow.storage_path, new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }));
  const { data: sources } = await admin.rpc('get_document_index_source', { p_document_id: docRow.id });
  const src = sources?.[0];
  await admin.rpc('replace_document_pdf_passages', {
    p_document_id: docRow.id,
    p_storage_object_id: src.storage_object_id,
    p_storage_version: src.storage_version,
    p_passages: [
      { page_number: 1, passage_number: 1, passage: 'Théorème de Cauchy : toute suite convergente est de Cauchy.' },
      { page_number: 2, passage_number: 1, passage: 'Critère de d Alembert pour les séries à termes positifs.' },
    ],
  });

  const measurePost = async (body, iterations) => {
    const durs = [];
    let lastStatus = 0;
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const res = await fetch(`${appUrl}/api/assistant/ask`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: account.cookieHeader,
        },
        body: JSON.stringify(body),
      });
      await res.text();
      lastStatus = res.status;
      durs.push(performance.now() - t0);
    }
    return { lastStatus, ...summarize(durs) };
  };

  const greeting = await measurePost({ question: 'Bonjour', mode: 'auto' }, 5);
  const retrieval = await measurePost(
    { question: 'Théorème de Cauchy', documentId: docRow.id, generate: false },
    5,
  );
  const workspaceRead = await measurePost(
    { question: 'What is on my schedule this week?', mode: 'auto' },
    5,
  );
  return { docRow, greeting, retrieval, workspaceRead };
}

async function profileWorkerIndexPhase(account, browser) {
  const sheet = await browser.newPage();
  await sheet.setContent(
    '<h1>Analyse Performance Baseline</h1><p>Théorème de Cauchy et suites convergentes. '.repeat(25) + '</p>',
  );
  const pdfBuf = await sheet.pdf();
  await sheet.close();

  const { data: doc, error: docErr } = await account.client
    .from('documents')
    .insert({ title: 'Worker Perf PDF', file_name: 'worker-perf.pdf', category: 'course_notes' })
    .select('id,storage_path')
    .single();
  if (docErr || !doc) throw docErr ?? new Error('insert doc failed');
  const up = await account.client.storage
    .from('study-documents')
    .upload(doc.storage_path, new Blob([pdfBuf], { type: 'application/pdf' }));
  if (up.error) throw up.error;
  await account.client.rpc('enqueue_document_pdf_index', { p_document_id: doc.id });

  const pyBin = process.env.GETSTUDY_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const workerEnv = {
    ...process.env,
    SUPABASE_URL: apiUrl,
    SUPABASE_INDEXER_KEY: serviceKey,
    GETSTUDY_PDF_SEMANTIC: '0',
  };
  const t0 = performance.now();
  const workerOut = execFileSync(
    pyBin,
    ['scripts/index_pdf.py', '--worker', '--once', '--worker-id', 'perf-stage1-worker'],
    { env: workerEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
  );
  const totalWallMs = Math.round((performance.now() - t0) * 100) / 100;
  const healthRaw = execFileSync(pyBin, ['scripts/index_pdf.py', '--health'], {
    env: workerEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const health = JSON.parse(healthRaw);
  return {
    doc,
    pdfBytes: pdfBuf.byteLength,
    totalWallMs,
    semanticEnabled: false,
    publishedCount24h: health?.recent_24h?.published_count ?? 0,
    failedCount24h: health?.recent_24h?.failed_count ?? 0,
    queuedRemaining: health?.queue?.queued_count ?? 0,
    workerOutputTail: workerOut.trim().slice(-240),
  };
}

async function profileFrontendMobileCdp(account, browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  // Track compressed transfer bytes + decoded body bytes for /login
  const loginAssets = { transferBytes: 0, decodedBytes: 0, jsCount: 0 };
  cdp.on('Network.loadingFinished', (ev) => {
    loginAssets.transferBytes += ev.encodedDataLength || 0;
  });
  await cdp.send('Network.enable');

  const navStart = performance.now();
  await page.goto(`${appUrl}/login`, { waitUntil: 'load' });
  await page.getByLabel('Email').waitFor({ state: 'visible', timeout: 20_000 });
  const loginLoadMs = Math.round((performance.now() - navStart) * 100) / 100;

  const loginPerf = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const paints = performance.getEntriesByType('paint');
    const fcp = paints.find((p) => p.name === 'first-contentful-paint')?.startTime ?? null;
    const resources = performance.getEntriesByType('resource').filter((r) => r.name.includes('/_next/static/'));
    const decodedJsBytes = resources
      .filter((r) => r.name.endsWith('.js'))
      .reduce((s, r) => s + (r.decodedBodySize || 0), 0);
    const transferJsBytes = resources
      .filter((r) => r.name.endsWith('.js'))
      .reduce((s, r) => s + (r.transferSize || 0), 0);
    return {
      domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
      fcpMs: fcp !== null ? Math.round(fcp) : null,
      decodedJsBytes,
      transferJsBytes,
      jsResourceCount: resources.filter((r) => r.name.endsWith('.js')).length,
    };
  });

  // Measure first-click Sign In interaction latency (click -> auth token response)
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Password').fill(account.password);
  const clickStart = performance.now();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${appUrl}/dashboard`, { timeout: 20_000 });
  const loginClickToDashboardMs = Math.round((performance.now() - clickStart) * 100) / 100;

  // Measure /ai-assistant load + composer typing INP approximation under 4x CPU throttle
  const aiStart = performance.now();
  await page.goto(`${appUrl}/ai-assistant`, { waitUntil: 'load' });
  const input = page.getByLabel('Ask about your course');
  await input.waitFor({ state: 'visible', timeout: 20_000 });
  const aiLoadMs = Math.round((performance.now() - aiStart) * 100) / 100;
  await input.click();
  const keyLatencies = [];
  for (const ch of 'Cauchy'.split('')) {
    const k0 = performance.now();
    await page.keyboard.type(ch);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    keyLatencies.push(performance.now() - k0);
  }

  await context.close();
  return {
    cpuThrottleRate: 4,
    viewport: '390x844',
    login: {
      loadMs: loginLoadMs,
      ...loginPerf,
      totalTransferBytes: loginAssets.transferBytes,
      clickToDashboardMs: loginClickToDashboardMs,
    },
    aiAssistant: {
      loadMs: aiLoadMs,
      composerKeystrokeFrameLatency: summarize(keyLatencies),
    },
  };
}

const account = await seedSyntheticAccount();
const browser = await chromium.launch({ channel: 'chrome' });
const cleanupDocs = [];
try {
  const bundle = measureNextBundleSizes();
  const worker = await profileWorkerIndexPhase(account, browser);
  cleanupDocs.push(worker.doc);
  const ledger = await profileLedgerContention(account.user.id);
  const ask = await profileAskHops(account);
  cleanupDocs.push(ask.docRow);
  const sqlPlan = profileSqlPlans(account.user.id, ask.docRow.id);
  const frontend = await profileFrontendMobileCdp(account, browser);

  const report = {
    capturedAtUtc: new Date().toISOString(),
    environment: 'local-disposable',
    syntheticTenantOnly: true,
    piiIncluded: false,
    bundle,
    ledger,
    sqlPlan,
    ask: {
      greeting: ask.greeting,
      retrieval: ask.retrieval,
      workspaceRead: ask.workspaceRead,
    },
    worker: {
      pdfBytes: worker.pdfBytes,
      totalWallMs: worker.totalWallMs,
      semanticEnabled: worker.semanticEnabled,
      publishedCount24h: worker.publishedCount24h,
      failedCount24h: worker.failedCount24h,
      queuedRemaining: worker.queuedRemaining,
    },
    frontend,
  };
  console.log('STAGE1_BASELINE_JSON_START');
  console.log(JSON.stringify(report, null, 2));
  console.log('STAGE1_BASELINE_JSON_END');
} finally {
  await browser.close();
  try {
    if (cleanupDocs.length) {
      await admin.storage.from('study-documents').remove(cleanupDocs.map((d) => d.storage_path));
      await admin.from('documents').delete().eq('owner_id', account.user.id);
    }
    await admin.auth.admin.deleteUser(account.user.id);
  } catch {
    // Disposable instance cleanup best-effort
  }
}

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { createClient } from '@supabase/supabase-js';
import { readVerifiedSupabaseStatus } from './local-test-target.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright/test');

const parsedRepeats = Number(process.env.GETSTUDY_K2_REPEATS ?? 3);
const REPEATS = Number.isInteger(parsedRepeats) && parsedRepeats >= 3 ? parsedRepeats : 3;

function data({ data: value, error }) {
  if (error) throw new Error(error.message);
  return value;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(val.toFixed(2));
}

function makeMinimalPdf(label) {
  const safe = label.replace(/[()\\]/g, '');
  const stream = `BT /F1 12 Tf 24 100 Td (${safe}) Tj ET`;
  return Buffer.from(
    `%PDF-1.4\n` +
      `1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n` +
      `2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n` +
      `3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>endobj\n` +
      `4 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n` +
      `5 0 obj<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n` +
      `xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000311 00000 n \n` +
      `trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n${360 + stream.length}\n%%EOF\n`,
    'utf8',
  );
}

async function seedRepresentativeUser(admin, apiUrl, publishableKey, tag) {
  const email = `k2-${tag}-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const { user } = data(
    await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: `${tag} Student` },
    }),
  );
  data(await admin.from('profiles').upsert({ id: user.id, time_zone: 'UTC' }));
  const subjects = data(
    await admin
      .from('subjects')
      .insert([
        { owner_id: user.id, name: `${tag} Linear Algebra`, color: '#3b82f6' },
        { owner_id: user.id, name: `${tag} Physics`, color: '#10b981' },
        { owner_id: user.id, name: `${tag} Analysis`, color: '#f59e0b' },
      ])
      .select('id'),
  );
  data(
    await admin.from('tasks').insert(
      Array.from({ length: 8 }, (_, i) => ({
        owner_id: user.id,
        subject_id: subjects[i % subjects.length].id,
        title: `${tag} Problem Set ${i + 1}`,
        due_date: new Date(Date.now() + (i - 1) * 86400000).toISOString().slice(0, 10),
        priority: i % 3 === 0 ? 'high' : 'medium',
      })),
    ),
  );
  const now = Date.now();
  data(
    await admin.from('calendar_events').insert(
      Array.from({ length: 6 }, (_, i) => ({
        owner_id: user.id,
        subject_id: subjects[i % subjects.length].id,
        title: `${tag} Session ${i + 1}`,
        kind: i === 0 ? 'exam' : 'university',
        time_zone: 'UTC',
        starts_at: new Date(now + (i + 1) * 86400000).toISOString(),
        ends_at: new Date(now + (i + 1) * 86400000 + 3600000).toISOString(),
      })),
    ),
  );
  data(
    await admin.from('flashcards').insert(
      Array.from({ length: 24 }, (_, i) => ({
        owner_id: user.id,
        subject_id: subjects[i % subjects.length].id,
        front: `${tag} Card ${i + 1}`,
        back: `Answer ${i + 1}`,
        next_review_date: new Date().toISOString().slice(0, 10),
      })),
    ),
  );

  const client = createClient(apiUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  data(await client.auth.signInWithPassword({ email, password }));
  for (let i = 0; i < 4; i += 1) {
    const row = data(
      await client
        .from('documents')
        .insert({
          title: `${tag} Lecture ${i + 1}`,
          file_name: `${tag.toLowerCase()}-lecture-${i + 1}.pdf`,
          subject_id: subjects[i % subjects.length].id,
          category: 'course_notes',
        })
        .select('id,storage_path')
        .single(),
    );
    const up = await client.storage
      .from('study-documents')
      .upload(row.storage_path, makeMinimalPdf(`${tag} lecture ${i + 1}`), {
        contentType: 'application/pdf',
        upsert: false,
      });
    if (up.error) throw new Error(up.error.message);
  }
  return { user, email, password, tag };
}

async function cleanupUser(admin, userId) {
  const docs = data(await admin.from('documents').select('storage_path').eq('owner_id', userId));
  if (docs.length) {
    await admin.storage.from('study-documents').remove(docs.map((d) => d.storage_path));
    await admin.from('documents').delete().eq('owner_id', userId);
  }
  await admin.auth.admin.deleteUser(userId);
}

async function installClsObserver(page) {
  await page.addInitScript(() => {
    window.__k2Cls = 0;
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) {
            window.__k2Cls += entry.value;
          }
        }
      });
      obs.observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Ignore unsupported environments.
    }
  });
}

async function readAndResetCls(page) {
  return page.evaluate(() => {
    const v = Number((window.__k2Cls || 0).toFixed(4));
    window.__k2Cls = 0;
    return v;
  });
}

async function measureAction(page, apiUrl, fn) {
  let requestCount = 0;
  let supabaseRequests = 0;
  let scriptDecodedBytes = 0;
  const scripts = [];
  const pendingBodies = [];

  const onRequest = (req) => {
    requestCount += 1;
    if (req.url().startsWith(apiUrl)) {
      supabaseRequests += 1;
    }
  };
  const onResponse = (res) => {
    if (res.request().resourceType() === 'script') {
      const url = res.url();
      pendingBodies.push(
        res
          .body()
          .then((buf) => {
            scriptDecodedBytes += buf.length;
            scripts.push({ url: url.split('/').slice(-1)[0], bytes: buf.length });
          })
          .catch(() => {}),
      );
    }
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  await page.evaluate(() => {
    window.__k2Cls = 0;
  }).catch(() => {});

  const t0 = performance.now();
  await fn();
  await page.waitForTimeout(250);
  const renderMs = Number((performance.now() - t0).toFixed(1));
  await Promise.all(pendingBodies);
  const cls = await readAndResetCls(page);

  page.off('request', onRequest);
  page.off('response', onResponse);

  scripts.sort((a, b) => b.bytes - a.bytes);
  return {
    renderMs,
    requestCount,
    supabaseRequests,
    scriptDecodedBytes,
    topScripts: scripts.slice(0, 5),
    cls,
  };
}

async function main() {
  const { target, status } = readVerifiedSupabaseStatus();
  const appUrl = target.appUrl;
  const apiUrl = target.apiUrl;
  const admin = createClient(apiUrl, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const coldSamples = { login: [], dashboard: [], calendar: [], documents: [], assistant: [] };
  const warmSamples = { dashboard: [], calendar: [], documents: [], assistant: [] };
  let topChunksObserved = [];
  let signOutIsolationPassed = false;
  let userA = null;
  let userB = null;
  let browser = null;

  try {
    userA = await seedRepresentativeUser(admin, apiUrl, status.PUBLISHABLE_KEY, 'Alpha');
    userB = await seedRepresentativeUser(admin, apiUrl, status.PUBLISHABLE_KEY, 'Beta');
    browser = await chromium.launch({ channel: 'chrome' });
    for (let run = 0; run < REPEATS; run += 1) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await installClsObserver(page);

      // 1. Cold /login
      const loginMetrics = await measureAction(page, apiUrl, async () => {
        await page.goto(`${appUrl}/login`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: /sign in/i }).waitFor({ state: 'visible', timeout: 15000 });
      });
      coldSamples.login.push(loginMetrics);

      // Sign in as Alpha
      await page.getByLabel(/email/i).fill(userA.email);
      await page.getByLabel(/password/i).fill(userA.password);
      await Promise.all([
        page.waitForURL(/\/dashboard/, { timeout: 20000 }),
        page.getByRole('button', { name: /sign in/i }).click(),
      ]);
      await page.getByText('Alpha Problem Set 1').waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});

      // 2. Cold /dashboard (hard reload)
      const dashCold = await measureAction(page, apiUrl, async () => {
        await page.goto(`${appUrl}/dashboard`, { waitUntil: 'networkidle' });
        await page.getByRole('heading', { name: /overview/i }).waitFor({ state: 'visible', timeout: 15000 });
      });
      coldSamples.dashboard.push(dashCold);
      if (run === 0) topChunksObserved = dashCold.topScripts;

      // 3. Cold /calendar (hard navigation)
      const calCold = await measureAction(page, apiUrl, async () => {
        await page.goto(`${appUrl}/calendar`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: /new session/i }).waitFor({ state: 'visible', timeout: 15000 });
      });
      coldSamples.calendar.push(calCold);

      // 4. Cold /documents (hard navigation)
      const docCold = await measureAction(page, apiUrl, async () => {
        await page.goto(`${appUrl}/documents`, { waitUntil: 'networkidle' });
        await page.getByText('Alpha Lecture 1').waitFor({ state: 'visible', timeout: 15000 });
      });
      coldSamples.documents.push(docCold);

      // 5. Cold /ai-assistant (hard navigation)
      const aiCold = await measureAction(page, apiUrl, async () => {
        await page.goto(`${appUrl}/ai-assistant`, { waitUntil: 'networkidle' });
        await page.locator('textarea, input[placeholder]').first().waitFor({ state: 'visible', timeout: 15000 });
      });
      coldSamples.assistant.push(aiCold);

      // 6. Warm client-side navigation pass (exercises AccountScopedCache!)
      const dashWarm = await measureAction(page, apiUrl, async () => {
        await page.getByRole('button', { name: /^Dashboard$/i }).click();
        await page.waitForURL(/\/dashboard/, { timeout: 15000 });
        await page.getByRole('heading', { name: /overview/i }).waitFor({ state: 'visible', timeout: 15000 });
      });
      warmSamples.dashboard.push(dashWarm);

      const calWarm = await measureAction(page, apiUrl, async () => {
        await page.getByRole('button', { name: /^Calendar$/i }).click();
        await page.waitForURL(/\/calendar/, { timeout: 15000 });
        await page.getByRole('button', { name: /new session/i }).waitFor({ state: 'visible', timeout: 15000 });
      });
      warmSamples.calendar.push(calWarm);

      const docWarm = await measureAction(page, apiUrl, async () => {
        await page.getByRole('button', { name: /^Documents$/i }).click();
        await page.waitForURL(/\/documents/, { timeout: 15000 });
        await page.getByText('Alpha Lecture 1').waitFor({ state: 'visible', timeout: 15000 });
      });
      warmSamples.documents.push(docWarm);

      const aiWarm = await measureAction(page, apiUrl, async () => {
        await page.getByRole('button', { name: /^AI Assistant$/i }).click();
        await page.waitForURL(/\/ai-assistant/, { timeout: 15000 });
        await page.locator('textarea, input[placeholder]').first().waitFor({ state: 'visible', timeout: 15000 });
      });
      warmSamples.assistant.push(aiWarm);

      // On the last run, verify sign-out isolation in the SAME browser context.
      if (run === REPEATS - 1) {
        await page.goto(`${appUrl}/settings`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: /sign out/i }).click();
        await page.waitForURL(/\/login/, { timeout: 15000 });
        await page.getByLabel(/email/i).fill(userB.email);
        await page.getByLabel(/password/i).fill(userB.password);
        await Promise.all([
          page.waitForURL(/\/dashboard/, { timeout: 20000 }),
          page.getByRole('button', { name: /sign in/i }).click(),
        ]);
        await page.goto(`${appUrl}/documents`, { waitUntil: 'networkidle' });
        await page.getByText('Beta Lecture 1').waitFor({ state: 'visible', timeout: 15000 });
        const bodyText = await page.locator('body').innerText();
        signOutIsolationPassed = bodyText.includes('Beta Lecture 1') && !bodyText.includes('Alpha Lecture 1');
      }

      await context.close();
    }

    const summarize = (arr) => ({
      runs: arr.length,
      medianRenderMs: median(arr.map((x) => x.renderMs)),
      medianRequests: median(arr.map((x) => x.requestCount)),
      medianSupabaseRequests: median(arr.map((x) => x.supabaseRequests)),
      medianScriptKb: Number((median(arr.map((x) => x.scriptDecodedBytes)) / 1024).toFixed(1)),
      maxCls: Math.max(...arr.map((x) => x.cls)),
    });

    console.log(
      JSON.stringify(
        {
          ok: signOutIsolationPassed,
          repeats: REPEATS,
          appUrl,
          signOutIsolationPassed,
          topDashboardChunksKb: topChunksObserved.map((s) => ({
            chunk: s.url,
            kb: Number((s.bytes / 1024).toFixed(1)),
          })),
          cold: Object.fromEntries(Object.entries(coldSamples).map(([k, v]) => [k, summarize(v)])),
          warm: Object.fromEntries(Object.entries(warmSamples).map(([k, v]) => [k, summarize(v)])),
        },
        null,
        2,
      ),
    );
    if (!signOutIsolationPassed) {
      process.exitCode = 1;
    }
  } finally {
    await Promise.allSettled([
      browser ? browser.close() : Promise.resolve(),
      userA ? cleanupUser(admin, userA.user.id) : Promise.resolve(),
      userB ? cleanupUser(admin, userB.user.id) : Promise.resolve(),
    ]);
  }
}

main();

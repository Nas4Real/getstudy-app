const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');
const {
  execTargetPsqlSync,
  readVerifiedSupabaseStatus,
  resolveLocalTestTarget,
} = require('./local-test-target.mjs');

const target = resolveLocalTestTarget();
const app = target.appUrl;
const api = target.apiUrl;

function data({ data, error }) {
  if (error) throw error;
  return data;
}

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

function getSupabaseAdmin() {
  const { status } = readVerifiedSupabaseStatus();
  return createClient(api, status.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}

async function createTempUser(t, admin, prefix) {
  const email = `${prefix}-${randomUUID()}@example.com`;
  const password = randomUUID() + '!9Q';
  const { user } = data(await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: `Test ${prefix}` },
  }));
  t.after(async () => {
    psql(`delete from course_ai.admin_roles where user_id = '${user.id}'::uuid;`);
    psql(`delete from course_ai.config_revisions where created_by = '${user.id}'::uuid;`);
    data(await admin.auth.admin.deleteUser(user.id));
  });
  return { user, email, password };
}

async function signInPage(page, email, password) {
  await page.goto(app + '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(app + '/dashboard');
  await expect(page.getByRole('button', { name: 'Subjects', exact: true })).toBeVisible({ timeout: 20000 });
}

test('/admin/ai fails closed to 404 for unauthenticated visitors and signed-in students (ADM-01)', async (t) => {
  const admin = getSupabaseAdmin();
  const student = await createTempUser(t, admin, 'stu-admin404');
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);

  // Unauthenticated /admin/ai and /api/admin/ai/overview both fail closed to 404
  const anonPage = await page.goto(app + '/admin/ai');
  assert.equal(anonPage.status(), 404);
  const anonApi = await page.request.get(app + '/api/admin/ai/overview');
  assert.equal(anonApi.status(), 404);

  // Signed-in regular student still receives 404 on /admin/ai and /api/admin/ai/*
  await signInPage(page, student.email, student.password);
  const stuPage = await page.goto(app + '/admin/ai');
  assert.equal(stuPage.status(), 404);
  const stuApi = await page.evaluate(async () => {
    const r = await fetch('/api/admin/ai/overview', { cache: 'no-store' });
    return { status: r.status, cacheControl: r.headers.get('cache-control') };
  });
  assert.equal(stuApi.status, 404);
  assert.match(stuApi.cacheControl || '', /no-store/i);
  assert.deepEqual(errors, []);
});

test('/admin/ai live browser control plane enforces RBAC across config_editor, observer, and owner', async (t) => {
  const admin = getSupabaseAdmin();
  const editor = await createTempUser(t, admin, 'editor-e2e');
  const observer = await createTempUser(t, admin, 'observer-e2e');
  const owner = await createTempUser(t, admin, 'owner-e2e');

  psql(`
    insert into course_ai.admin_roles (user_id, role, active, granted_by) values
      ('${editor.user.id}'::uuid, 'config_editor', true, 'e2e-test'),
      ('${observer.user.id}'::uuid, 'observer', true, 'e2e-test'),
      ('${owner.user.id}'::uuid, 'owner', true, 'e2e-test');
  `);

  t.after(() => {
    const remainingAdmins = Number(psql(`select count(*) from course_ai.admin_roles where granted_by = 'e2e-test';`));
    const approvedEndpoints = Number(psql(`select count(*) from course_ai.endpoint_approvals where approval_status = 'approved';`));
    const extDisabled = psql(`select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`);
    assert.equal(remainingAdmins, 0);
    assert.equal(approvedEndpoints, 0);
    assert.equal(extDisabled, 't');
  });

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const errors = [];

  async function attachCspMonitor(page, label) {
    await page.exposeFunction('__reportCspViolation', (detail) => {
      errors.push(`${label} CSP violation: ${detail}`);
    });
    await page.addInitScript(() => {
      window.addEventListener('securitypolicyviolation', (event) => {
        if (typeof window.__reportCspViolation === 'function') {
          window.__reportCspViolation(`${event.violatedDirective}:${event.blockedURI || 'inline'}`);
        }
      });
    });
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => {
      if (msg.type() === 'error' && /Content Security Policy|Refused to/i.test(msg.text())) {
        errors.push(`${label} CSP console error: ${msg.text()}`);
      }
    });
  }

  // 1. config_editor: creates, edits (PATCH), and validates a draft; blocked from endpoint registration & evaluator/owner mutations
  const editorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const editorPage = await editorCtx.newPage();
  await attachCspMonitor(editorPage, 'editor');
  editorPage.setDefaultTimeout(15000);

  await signInPage(editorPage, editor.email, editor.password);
  const edRes = await editorPage.goto(app + '/admin/ai');
  assert.equal(edRes.status(), 200);
  assert.ok((edRes.headers()['content-security-policy'] || '').includes("'nonce-"), '/admin/ai must enforce nonce CSP');
  assert.equal(edRes.headers()['content-security-policy-report-only'], undefined);
  await expect(editorPage.getByRole('heading', { name: 'AI Studio Overview', exact: true })).toBeVisible();
  await expect(editorPage.locator('header').getByText('config_editor', { exact: true })).toBeVisible();
  await expect(editorPage.getByText('$0.00', { exact: true }).first()).toBeVisible();

  // Overview executive cockpit
  await expect(editorPage.getByText('Paused', { exact: true }).first()).toBeVisible();

  // AI Profiles: switch profile, open layer editor modal, verify live routing drawer
  await editorPage.getByRole('button', { name: 'AI Profiles', exact: true }).first().click();
  await expect(editorPage.getByRole('heading', { name: 'AI Profiles', exact: true })).toBeVisible();
  await expect(editorPage.getByTestId('ai-studio-profiles-page')).toBeVisible();
  await editorPage.getByRole('button', { name: /Premium AI/i }).first().click();

  // Models -> Model Library: V8.3 candidates live here, owner-only Add Model button hidden for config_editor
  await editorPage.getByRole('button', { name: /^Models/i }).first().click();
  await expect(editorPage.getByRole('heading', { name: 'Models & Releases', exact: true })).toBeVisible();
  await expect(editorPage.getByRole('button', { name: 'Add Model', exact: true })).toHaveCount(0);
  await expect(editorPage.getByText('Verification Locked').first()).toBeVisible();

  // Safety & Logs hides Export Audit CSV for config_editor
  await editorPage.getByRole('button', { name: /Safety & Logs/i }).first().click();
  await expect(editorPage.getByRole('button', { name: 'Export Audit CSV' })).toHaveCount(0);

  // Analytics & Users -> Estimator: BigInt cost diff & fee toggle
  await editorPage.getByRole('button', { name: /Analytics & Users/i }).first().click();
  await editorPage.getByRole('tab', { name: /Estimator/i }).click();
  await expect(editorPage.getByTestId('v83-cost-diff-preview')).toBeVisible();
  await editorPage.getByRole('button', { name: '8.0% fee', exact: true }).click();
  await expect(editorPage.getByRole('button', { name: '8.0% fee', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // AI Profiles -> Advanced Direct Live Tutor Routing: create local-only draft, then edit (PATCH) & validate under Models -> Releases
  await editorPage.getByRole('button', { name: 'AI Profiles', exact: true }).first().click();
  await editorPage.getByRole('button', { name: /Advanced: Direct Live Tutor Routing/i }).click();
  await editorPage.locator('#studio-audit-reason').fill('E2E local draft creation');
  await editorPage.getByRole('button', { name: 'Create Local-Only Draft', exact: true }).click();

  await expect(editorPage.getByRole('button', { name: 'Edit Config', exact: true }).first()).toBeVisible({ timeout: 15000 });
  await editorPage.getByRole('button', { name: 'Edit Config', exact: true }).first().click();
  await editorPage.locator('#draft-rrf-k').fill('50');
  await editorPage.locator('#studio-audit-reason').fill('E2E tune RRF K via draft editor');
  await editorPage.getByRole('button', { name: /Update Draft v\d+/i }).click();

  await expect(editorPage.getByText(/k=50/i).first()).toBeVisible({ timeout: 15000 });
  await editorPage.getByRole('button', { name: 'Close release inspector' }).click().catch(() => {});
  await editorPage.getByRole('button', { name: 'Validate', exact: true }).first().click();
  await expect(editorPage.getByText('validated', { exact: true }).first()).toBeVisible({ timeout: 15000 });

  // Editor cannot self-record evaluation evidence (403 forbidden)
  const revId = psql(`select revision_id::text from course_ai.config_revisions where created_by = '${editor.user.id}'::uuid order by created_at desc limit 1;`);
  assert.match(revId, /^[0-9a-f-]{36}$/);
  const evalForbidden = await editorPage.evaluate(async (id) => {
    const r = await fetch(`/api/admin/ai/revisions/${id}/evaluations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, revId);
  assert.equal(evalForbidden.status, 403);
  assert.equal(evalForbidden.body?.error, 'forbidden');
  await editorCtx.close();

  // 2. observer: read-only governance & analytics inspection works, zero mutation controls rendered
  const obsCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const obsPage = await obsCtx.newPage();
  await attachCspMonitor(obsPage, 'observer');
  obsPage.setDefaultTimeout(15000);

  await signInPage(obsPage, observer.email, observer.password);
  const obsRes = await obsPage.goto(app + '/admin/ai');
  assert.equal(obsRes.status(), 200);
  await obsPage.getByRole('button', { name: 'AI Profiles', exact: true }).first().click();
  await expect(obsPage.getByRole('button', { name: 'Save Profile Draft' })).toHaveCount(0);
  await expect(obsPage.getByRole('button', { name: 'Create Local-Only Draft' })).toHaveCount(0);

  await obsPage.getByRole('button', { name: /^Models/i }).first().click();
  await obsPage.getByRole('tab', { name: /Releases/i }).click();
  await obsPage.getByRole('button', { name: 'Inspect Governance', exact: true }).first().click();
  await expect(obsPage.getByText(/Live Review Binding:/i)).toBeVisible({ timeout: 10000 });
  await expect(obsPage.getByText('Review Current: NO')).toBeVisible();
  await expect(obsPage.getByRole('button', { name: 'Record Evaluation Run' })).toHaveCount(0);
  await expect(obsPage.getByRole('button', { name: 'Record Release Decision' })).toHaveCount(0);
  await obsPage.getByRole('button', { name: 'Close release inspector' }).click();

  await obsPage.getByRole('button', { name: /Safety & Logs/i }).first().click();
  await expect(obsPage.getByRole('button', { name: 'Export Audit CSV' })).toHaveCount(0);

  await obsPage.getByRole('button', { name: /Analytics & Users/i }).first().click();
  await expect(obsPage.getByRole('heading', { name: 'Live Spend & Usage', exact: true })).toBeVisible();
  await expect(obsPage.getByRole('heading', { name: 'Latency by Layer & Total', exact: true })).toBeVisible();
  await expect(obsPage.getByRole('tab', { name: /Users & Plans/i })).toHaveCount(0);
  await expect(obsPage.getByRole('button', { name: 'Load Account Usage (Audited)' })).toHaveCount(0);
  await expect(obsPage.getByRole('button', { name: 'Export Usage CSV' })).toHaveCount(0);
  const obsAccountsForbidden = await obsPage.evaluate(async () => {
    const r = await fetch('/api/admin/ai/analytics/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  });
  assert.equal(obsAccountsForbidden.status, 403);
  assert.equal(obsAccountsForbidden.body?.error, 'forbidden');
  await obsCtx.close();

  // 3. owner: registers a safe draft model endpoint (blocking :free slugs), checks kill-switches/audit CSV, and inspects audited analytics
  const tempEndpointId = `e2e-draft-${randomUUID().slice(0, 8)}`;
  t.after(() => {
    psql(`delete from course_ai.endpoint_approvals where endpoint_id = '${tempEndpointId}';`);
  });

  const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ownerPage = await ownerCtx.newPage();
  await attachCspMonitor(ownerPage, 'owner');
  ownerPage.setDefaultTimeout(15000);

  await signInPage(ownerPage, owner.email, owner.password);
  const ownerRes = await ownerPage.goto(app + '/admin/ai');
  assert.equal(ownerRes.status(), 200);

  // Models -> Model Library: Add Model modal + OpenRouter preset prefill + forbidden :free slug block + valid draft registration
  await ownerPage.getByRole('button', { name: /^Models/i }).first().click();
  await ownerPage.getByRole('button', { name: 'Add Model', exact: true }).click();
  await expect(ownerPage.getByRole('heading', { name: 'Register Model Endpoint', exact: true })).toBeVisible();
  await ownerPage.getByRole('button', { name: /Gemini 2\.5 Flash/i }).click();
  await expect(ownerPage.locator('#endpoint-provider-input')).toHaveValue('Google');
  await expect(ownerPage.locator('#endpoint-model-revision-input')).toHaveValue('google/gemini-2.5-flash-preview-05-20');

  await ownerPage.locator('#endpoint-id-input').fill(tempEndpointId);
  await ownerPage.locator('#endpoint-model-revision-input').fill('openai/gpt-4.1-mini:free');
  await expect(ownerPage.getByText(/Forbidden OpenRouter alias/i)).toBeVisible();
  await expect(ownerPage.getByRole('button', { name: 'Register Model Endpoint', exact: true })).toBeDisabled();

  await ownerPage.locator('#endpoint-provider-input').fill('OpenAI');
  await ownerPage.locator('#endpoint-model-revision-input').fill('openai/gpt-4.1-mini-2025-04-14');
  await ownerPage.locator('#studio-ops-reason').fill('E2E register draft ZDR endpoint');
  await ownerPage.getByRole('button', { name: 'Register Model Endpoint', exact: true }).click();
  await expect(ownerPage.getByText(tempEndpointId, { exact: true }).first()).toBeVisible({ timeout: 15000 });
  await expect(ownerPage.getByText('Not Routable', { exact: true }).first()).toBeVisible();

  // AI Profiles -> Advanced Direct Live Tutor Routing: selecting an unapproved draft model surfaces live validation preview
  await ownerPage.getByRole('button', { name: 'AI Profiles', exact: true }).first().click();
  await ownerPage.getByRole('button', { name: /Advanced: Direct Live Tutor Routing/i }).click();
  await ownerPage.locator('#draft-primary-endpoint').selectOption(tempEndpointId);
  await expect(ownerPage.getByText(/Will fail validation: Status is draft/i)).toBeVisible();

  // Safety & Logs
  await ownerPage.getByRole('button', { name: /Safety & Logs/i }).first().click();
  await expect(ownerPage.getByText('external_inference_disabled', { exact: true })).toBeVisible();
  await expect(ownerPage.getByText('Paused', { exact: true }).first()).toBeVisible();
  await expect(ownerPage.getByText('config.draft.create').first()).toBeVisible();

  const csvResult = await ownerPage.evaluate(async () => {
    const r = await fetch('/api/admin/ai/audit/export', { method: 'POST', cache: 'no-store' });
    return {
      status: r.status,
      ct: r.headers.get('content-type'),
      cacheControl: r.headers.get('cache-control'),
      text: await r.text(),
    };
  });
  assert.equal(csvResult.status, 200);
  assert.match(csvResult.ct || '', /text\/csv/i);
  assert.match(csvResult.cacheControl || '', /no-store/i);
  assert.ok(csvResult.text.includes('\r\n'), 'expected RFC4180 CRLF line endings in CSV export');
  assert.match(csvResult.text, /eventId,createdAt,actorRole,action,targetType,targetId,environment,reason/);
  assert.match(csvResult.text, /config\.draft\.create/);
  assert.ok(csvResult.text.includes(revId), 'expected current run revision id in exported audit CSV');

  // Analytics & Users -> Users & Plans: Owner loads audited per-account usage ledger and exports formula-safe usage CSV
  await ownerPage.getByRole('button', { name: /Analytics & Users/i }).first().click();
  await ownerPage.getByRole('tab', { name: /Users & Plans/i }).click();
  await expect(ownerPage.getByRole('button', { name: 'Load Account Usage (Audited)', exact: true })).toBeVisible();
  await ownerPage.getByRole('button', { name: 'Load Account Usage (Audited)', exact: true }).click();
  await expect(ownerPage.getByText(/Loaded \d+ account usage record/i)).toBeVisible({ timeout: 10000 });
  const usageCsvRes = await ownerPage.evaluate(async () => {
    const r = await fetch('/api/admin/ai/analytics/accounts/export', { method: 'POST', cache: 'no-store' });
    return {
      status: r.status,
      ct: r.headers.get('content-type'),
      cacheControl: r.headers.get('cache-control'),
      text: await r.text(),
    };
  });
  assert.equal(usageCsvRes.status, 200);
  assert.match(usageCsvRes.ct || '', /text\/csv/i);
  assert.match(usageCsvRes.cacheControl || '', /no-store/i);
  assert.match(usageCsvRes.text, /periodKey,timeBasis,asOf,accountId,aiPaused/);
  await ownerCtx.close();

  assert.deepEqual(errors, []);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');

const app = 'http://127.0.0.1:' + Number(process.env.GETSTUDY_TEST_PORT ?? 3100);
const api = 'http://127.0.0.1:55421';
const localEngine = process.platform === 'win32'
  ? 'npipe:////./pipe/dockerDesktopLinuxEngine'
  : 'unix:///var/run/docker.sock';

function data({ data, error }) {
  if (error) throw error;
  return data;
}

function psql(sql) {
  return execFileSync(
    'docker',
    ['--host', localEngine, 'exec', '-i', 'supabase_db_GetStudy', 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'],
    {
      input: sql,
      encoding: 'utf8',
      env: { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: localEngine },
    },
  ).trim();
}

function getSupabaseAdmin() {
  const status = JSON.parse(execFileSync(process.env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: localEngine },
  }));
  assert.equal(status.API_URL, api);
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

  // 1. config_editor: creates and validates a local-only draft, blocked from evaluator & owner mutations
  const editorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const editorPage = await editorCtx.newPage();
  editorPage.on('pageerror', error => errors.push(error.message));
  editorPage.setDefaultTimeout(15000);

  await signInPage(editorPage, editor.email, editor.password);
  const edRes = await editorPage.goto(app + '/admin/ai');
  assert.equal(edRes.status(), 200);
  await expect(editorPage.getByRole('heading', { name: 'AI Studio Overview', exact: true })).toBeVisible();
  await expect(editorPage.getByText('config_editor', { exact: true }).first()).toBeVisible();
  await expect(editorPage.getByText('Not configured ($0.000000)')).toBeVisible();
  await expect(editorPage.getByRole('button', { name: 'Export Audit CSV' })).toHaveCount(0);

  await editorPage.locator('#studio-audit-reason').fill('E2E local draft creation');
  await editorPage.getByRole('button', { name: 'Create Local-Only Draft', exact: true }).click();
  await expect(editorPage.getByRole('button', { name: 'Validate', exact: true }).first()).toBeVisible({ timeout: 15000 });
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

  // 2. observer: read-only governance inspection works, zero mutation controls rendered
  const obsCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const obsPage = await obsCtx.newPage();
  obsPage.on('pageerror', error => errors.push(error.message));
  obsPage.setDefaultTimeout(15000);

  await signInPage(obsPage, observer.email, observer.password);
  const obsRes = await obsPage.goto(app + '/admin/ai');
  assert.equal(obsRes.status(), 200);
  await expect(obsPage.getByRole('button', { name: 'Create Local-Only Draft' })).toHaveCount(0);
  await expect(obsPage.getByRole('button', { name: 'Export Audit CSV' })).toHaveCount(0);
  await obsPage.getByRole('button', { name: 'Inspect Governance', exact: true }).click();
  await expect(obsPage.getByText(/Live Review Binding:/i)).toBeVisible({ timeout: 10000 });
  await expect(obsPage.getByText('Review Current: NO')).toBeVisible();
  await expect(obsPage.getByRole('button', { name: 'Record Evaluation Run' })).toHaveCount(0);
  await expect(obsPage.getByRole('button', { name: 'Record Release Decision' })).toHaveCount(0);
  await expect(obsPage.getByRole('heading', { name: 'Operations Analytics & Per-Account Cost Control', exact: true })).toBeVisible();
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

  // 3. owner: sees kill-switches, operations, immutable audit events, and exports CSV
  const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ownerPage = await ownerCtx.newPage();
  ownerPage.on('pageerror', error => errors.push(error.message));
  ownerPage.setDefaultTimeout(15000);

  await signInPage(ownerPage, owner.email, owner.password);
  const ownerRes = await ownerPage.goto(app + '/admin/ai');
  assert.equal(ownerRes.status(), 200);
  await expect(ownerPage.getByText('external_inference_disabled', { exact: true })).toBeVisible();
  await expect(ownerPage.getByText('DISABLED (BLOCKED)').first()).toBeVisible();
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

  // Owner loads audited per-account usage ledger and exports formula-safe usage CSV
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

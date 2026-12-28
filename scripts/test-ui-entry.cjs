const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');
const { readVerifiedSupabaseStatus, resolveLocalTestTarget } = require('./local-test-target.mjs');

const target = resolveLocalTestTarget();
const app = target.appUrl;
const api = target.apiUrl;

function data({ data, error }) {
  if (error) throw error;
  return data;
}

function minimalPdfBuffer() {
  return Buffer.from(
    '%PDF-1.4\n' +
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n' +
    '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\n' +
    'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
    'trailer<< /Size 4 /Root 1 0 R >>\nstartxref\n182\n%%EOF\n',
    'utf8'
  );
}

function getSupabaseAdmin() {
  const { status } = readVerifiedSupabaseStatus();
  return createClient(api, status.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}

async function createTempUser(t, admin) {
  const email = 'ui-entry-' + randomUUID() + '@example.com';
  const password = randomUUID() + '!9Q';
  const { user } = data(await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: 'Lina Martin' },
  }));
  t.after(async () => {
    const rows = data(await admin.from('documents').select('storage_path').eq('owner_id', user.id));
    if (rows.length) {
      data(await admin.storage.from('study-documents').remove(rows.map(row => row.storage_path)));
      data(await admin.from('documents').delete().eq('owner_id', user.id));
    }
    data(await admin.auth.admin.deleteUser(user.id));
  });
  return { user, email, password };
}

async function openBrowserPage(t) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  const syntheticViolations = [];
  let allowSyntheticProbe = false;
  await page.exposeFunction('__reportCspViolation', (detail) => {
    if (allowSyntheticProbe) syntheticViolations.push(detail);
    else errors.push('CSP violation: ' + detail);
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
      if (!allowSyntheticProbe) errors.push('CSP console error: ' + msg.text());
    }
  });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/assistant')) errors.push('Unexpected assistant request: ' + url.pathname);
    if (url.pathname.startsWith('/rest/v1/')) assert.equal(url.origin, api);
  });
  page.setDefaultTimeout(15000);
  return {
    browser,
    page,
    errors,
    syntheticViolations,
    setSyntheticProbe: (enabled) => { allowSyntheticProbe = enabled; },
  };
}

test('landing page renders Alula sections, billing toggle, auth modal, and has no overflow or broken anchors', async (t) => {
  const { page, errors, syntheticViolations, setSyntheticProbe } = await openBrowserPage(t);
  const homeRes = await page.goto(app + '/');
  const cspHeader = homeRes.headers()['content-security-policy'] || '';
  assert.ok(cspHeader.includes("'nonce-") && cspHeader.includes("'strict-dynamic'"), 'landing page must enforce nonce CSP');
  assert.equal(homeRes.headers()['content-security-policy-report-only'], undefined, 'report-only CSP header must be removed');
  assert.equal(/script-src[^;]*'unsafe-inline'/.test(cspHeader), false);

  // Verify initial landing page load itself triggered zero errors or CSP violations before running the synthetic XSS probe
  assert.deepEqual(errors, []);

  // Confirm enforced CSP actively blocks inline event-handler XSS and emits a real violation
  setSyntheticProbe(true);
  const inlineEventRan = await page.evaluate(async () => {
    const host = document.createElement('div');
    host.innerHTML = '<img src="data:image/gif;base64,invalid" onerror="window.__cspXssRan = true">';
    document.body.appendChild(host);
    await new Promise((resolve) => setTimeout(resolve, 150));
    host.remove();
    return Boolean(window.__cspXssRan);
  });
  setSyntheticProbe(false);
  assert.equal(inlineEventRan, false, 'inline onerror XSS handler must be blocked by enforced CSP');
  assert.ok(
    syntheticViolations.some((v) => v.startsWith('script-src')),
    'enforced CSP must emit a script-src securitypolicyviolation for blocked inline handler',
  );

  await expect(page.getByRole('heading', { name: /One workspace/i })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign Up', exact: true })).toBeVisible();

  // Verify no broken href="#" placeholder links remain
  assert.equal(await page.locator('a[href="#"]').count(), 0);

  // Navigate to Pricing via navbar and test Monthly / Yearly toggle
  await page.getByRole('button', { name: 'Pricing', exact: true }).click();
  const monthlyTab = page.getByRole('tab', { name: 'Monthly Billing' });
  const yearlyTab = page.getByRole('tab', { name: 'Yearly Billing' });
  await expect(yearlyTab).toBeVisible();
  await expect(yearlyTab).toHaveAttribute('aria-selected', 'true');
  await monthlyTab.click();
  await expect(monthlyTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('$9', { exact: true }).first()).toBeVisible();
  await yearlyTab.click();
  await expect(page.getByText('$7', { exact: true }).first()).toBeVisible();

  // Open Log In modal, verify URL query & Escape close
  await page.getByRole('button', { name: 'Log In', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByLabel('Email')).toBeVisible();
  assert.equal(new URL(page.url()).searchParams.get('auth'), 'login');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  assert.equal(new URL(page.url()).searchParams.get('auth'), null);

  // Open Sign Up modal directly
  await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('heading', { name: /Build your personal/i })).toBeVisible();
  assert.equal(new URL(page.url()).searchParams.get('auth'), 'signup');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Verify no horizontal overflow across desktop and mobile viewports
  for (const width of [1440, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert(
      overflow.scrollWidth <= overflow.innerWidth,
      `Horizontal overflow on / at ${width}px: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
    );
  }

  assert.deepEqual(errors, []);
});

test('auth guards protect /onboarding and /splash, and /login handles modes, errors, and signed-in redirect', async (t) => {
  const admin = getSupabaseAdmin();
  const { email, password } = await createTempUser(t, admin);
  const { page, errors } = await openBrowserPage(t);

  // Unauthenticated access to /onboarding and /splash must redirect to /login
  await page.goto(app + '/onboarding');
  await page.waitForURL(app + '/login');
  await page.goto(app + '/splash');
  await page.waitForURL(app + '/login');

  // Expired link banner
  await page.goto(app + '/login?auth=expired');
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText(/expired/i);

  // Mode query (including repeated query params) opens directly in Sign Up mode without 500
  const repeatedRes = await page.goto(app + '/login?mode=signup&mode=signin');
  assert.equal(repeatedRes.status(), 200);
  await expect(page.getByRole('heading', { name: /Build your personal/i })).toBeVisible();

  // Invalid credentials show error alert and stay on /login, with private no-store header from proxy
  const loginRes = await page.goto(app + '/login');
  assert.match(loginRes.headers()['cache-control'] || '', /no-store/i);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('WrongPassword123!');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  assert.equal(new URL(page.url()).pathname, '/login');

  // Valid sign in redirects to /dashboard, and revisiting /login redirects straight to /dashboard
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(app + '/dashboard');
  await expect(page.getByRole('link', { name: 'Subjects', exact: true })).toBeVisible({ timeout: 20000 });

  await page.goto(app + '/login');
  await page.waitForURL(app + '/dashboard');

  assert.deepEqual(errors, []);
});

test('signed-in onboarding saves a real private PDF to Documents and transitions through /splash to chosen view', async (t) => {
  const admin = getSupabaseAdmin();
  const { user, email, password } = await createTempUser(t, admin);
  const { page, errors } = await openBrowserPage(t);

  // Sign in via Landing page Alula modal
  await page.goto(app + '/');
  await page.getByRole('button', { name: 'Log In', exact: true }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(app + '/dashboard');

  // Enter Onboarding
  await page.goto(app + '/onboarding');
  await expect(page.getByRole('heading', { name: /Choose your/i })).toBeVisible();

  // Paid plan CTAs must be disabled Coming soon (no fake billing activation)
  const comingSoonButtons = page.getByRole('button', { name: /Coming soon/i });
  assert.equal(await comingSoonButtons.count(), 2);
  await expect(comingSoonButtons.nth(0)).toBeDisabled();
  await expect(comingSoonButtons.nth(1)).toBeDisabled();

  // Continue for free -> keyboard-accessible Continue now button -> Step 2
  await page.getByRole('button', { name: 'Continue for free', exact: true }).click();
  const continueNow = page.getByRole('button', { name: /Continue now/i });
  await expect(continueNow).toBeVisible();
  await continueNow.click();

  await expect(page.getByRole('heading', { name: /Add your/i })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  // Step 3: attach a real synthetic PDF via hidden course file input
  await expect(page.getByRole('heading', { name: /Add your/i })).toBeVisible();
  const courseInput = page.locator('input[type="file"][multiple]');
  await courseInput.setInputFiles({
    name: 'cours-algebre.pdf',
    mimeType: 'application/pdf',
    buffer: minimalPdfBuffer(),
  });
  await expect(page.getByText('1 file attached', { exact: true })).toBeVisible();
  await expect(page.getByText('cours-algebre.pdf', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  // Step 4: select Revision Calendar and save real upload
  await expect(page.getByRole('heading', { name: /Tune your/i })).toBeVisible();
  const calendarOption = page.getByRole('button', { name: /Revision Calendar/i });
  await calendarOption.click();
  await expect(calendarOption).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Save files and continue', exact: true }).click();

  // Redirects to /splash?view=calendar and auto-continues to /calendar
  await page.waitForURL(app + '/splash?view=calendar');
  await expect(page.locator('#view-splash')).toBeVisible();
  await page.waitForURL(app + '/calendar', { timeout: 15000 });

  // The assistant has a dedicated entry and no inline actions.
  await expect(page.getByRole('link', { name: /^(AI Assistant|AI)$/ }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /ask AI|AI suggest/i })).toHaveCount(0);

  // Verify uploaded PDF is persisted in both Supabase DB and /documents UI
  const savedRows = data(await admin.from('documents').select('id, title, storage_path').eq('owner_id', user.id));
  assert.equal(savedRows.length, 1);
  assert.equal(savedRows[0].title, 'cours-algebre.pdf');

  await page.getByRole('link', { name: 'Documents', exact: true }).first().click();
  await page.waitForURL(app + '/documents');
  await expect(page.getByText('cours-algebre.pdf', { exact: true })).toBeVisible();

  // Verify /splash sanitizes invalid external view param to /dashboard
  await page.goto(app + '/splash?view=https://evil.example');
  await expect(page.locator('#view-splash')).toBeVisible();
  await page.getByRole('button', { name: 'Skip', exact: true }).click();
  await page.waitForURL(app + '/dashboard');

  // Signed-in user visiting landing page sees Variant A profile circle instead of Log In / Sign Up
  await page.goto(app + '/');
  const accountBtn = page.getByRole('button', { name: 'Open account menu', exact: true });
  await expect(accountBtn).toBeVisible();
  await expect(page.getByRole('button', { name: 'Log In', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign Up', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open Dashboard', exact: true })).toBeVisible();

  await accountBtn.click();
  const accountMenu = page.getByRole('menu', { name: 'Account menu' });
  await expect(accountMenu).toBeVisible();
  await expect(accountMenu.getByRole('menuitem', { name: 'Open Dashboard' })).toBeVisible();
  await expect(accountMenu.getByRole('menuitem', { name: 'Profile & Settings' })).toBeVisible();
  await accountMenu.getByRole('menuitem', { name: 'Sign Out' }).click();

  await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open account menu', exact: true })).toHaveCount(0);

  // Confirm server session cookie is genuinely cleared after full reload
  await page.reload();
  await expect(page.getByRole('button', { name: 'Log In', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Free', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open account menu', exact: true })).toHaveCount(0);

  assert.deepEqual(errors, []);
});

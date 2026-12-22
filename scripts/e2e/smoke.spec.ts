import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { readVerifiedSupabaseStatus, resolveLocalTestTarget } from '../local-test-target.mjs';

const target = resolveLocalTestTarget();

interface ErrorTracker {
  readonly errors: string[];
}

async function attachErrorTracker(page: Page): Promise<ErrorTracker> {
  const errors: string[] = [];

  await page.exposeFunction('__reportSmokeCspViolation', (detail: string) => {
    errors.push(`CSP violation: ${detail}`);
  });

  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (event) => {
      const reporter = (window as Window & { __reportSmokeCspViolation?: (detail: string) => void })
        .__reportSmokeCspViolation;
      if (typeof reporter === 'function') {
        reporter(`${event.violatedDirective}:${event.blockedURI || 'inline'}`);
      }
    });
  });

  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  return { errors };
}

test('public landing and login entry enforce nonce CSP and deny unauthenticated admin/workspace access', async ({
  page,
  request,
}) => {
  const tracker = await attachErrorTracker(page);

  const homeResponse = await page.goto('/');
  expect(homeResponse).not.toBeNull();
  expect(homeResponse?.status()).toBe(200);

  const csp = homeResponse?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("'nonce-");
  expect(csp).toContain("'strict-dynamic'");
  expect(homeResponse?.headers()['content-security-policy-report-only']).toBeUndefined();
  expect(/script-src[^;]*'unsafe-inline'/.test(csp)).toBe(false);

  await expect(page.getByRole('heading', { name: /One workspace/i })).toBeVisible();

  const authQueryResponse = await page.goto('/?auth=login');
  expect(authQueryResponse?.status()).toBe(200);
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByLabel('Email')).toBeVisible();

  const adminUsersRes = await request.get('/api/admin/users');
  expect(adminUsersRes.status()).toBe(404);

  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login$/);

  expect(tracker.errors).toEqual([]);
});

test('authenticated student hydrates RSC-preloaded workspace routes and purges reminder storage on sign-out', async ({
  page,
}) => {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(target.apiUrl, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const email = `smoke-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const created = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: 'Smoke Student' },
  });
  if (created.error || !created.data.user) {
    throw created.error ?? new Error('Failed to create disposable smoke user');
  }
  const userId = created.data.user.id;

  try {
    const tracker = await attachErrorTracker(page);

    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(/\/dashboard$/);

    await expect(page.getByRole('button', { name: 'Subjects', exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });

    // Verify RSC-preloaded workspace routes hydrate cleanly with zero console/CSP errors
    for (const route of ['/documents', '/flashcards', '/subjects', '/ai-assistant']) {
      const response = await page.goto(route);
      expect(response?.status(), `GET ${route} should return 200`).toBe(200);
      await page.waitForLoadState('networkidle');
    }

    // Signed-in non-admin must still receive 404 on admin APIs (zero existence leak)
    const adminApiRes = await page.request.get('/api/admin/users');
    expect(adminApiRes.status()).toBe(404);

    // Seed a user-scoped reminder cache entry and confirm sign-out clears it
    const reminderKey = `getstudy:reminders:${userId}:smoke`;
    await page.evaluate((key) => {
      window.localStorage.setItem(key, JSON.stringify({ tested: true }));
    }, reminderKey);

    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'User profile and account options' }).first().click();
    await page.getByRole('button', { name: 'Sign Out', exact: true }).click();
    await page.waitForURL(/\/(login)?$/);

    const remainingValue = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      reminderKey,
    );
    expect(remainingValue).toBeNull();

    // After sign-out, protected routes redirect to /login
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login$/);

    expect(tracker.errors).toEqual([]);
  } finally {
    await admin.auth.admin.deleteUser(userId);
  }
});

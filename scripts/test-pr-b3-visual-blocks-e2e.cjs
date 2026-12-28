const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');
const { readVerifiedSupabaseStatus, resolveLocalTestTarget } = require('./local-test-target.mjs');

const target = resolveLocalTestTarget();
const app = target.appUrl;
const api = target.apiUrl;

function data({ data: value, error }) {
  if (error) throw error;
  return value;
}

test('PR B3 E2E: table_block, variation_table_block, and plot_block render with 0 CSP violations, WCAG semantics, and 375px mobile safety', async (t) => {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(api, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const email = `pr-b3-e2e-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const { user } = data(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  t.after(async () => {
    await admin.auth.admin.deleteUser(user.id);
  });

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  const cspViolations = [];
  const runtimeErrors = [];
  await page.exposeFunction('__reportB3CspViolation', (detail) => {
    cspViolations.push(detail);
  });
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (event) => {
      if (typeof window.__reportB3CspViolation === 'function') {
        window.__reportB3CspViolation(
          `${event.violatedDirective}:${event.blockedURI || 'inline'}`,
        );
      }
    });
  });
  page.on('pageerror', (err) => runtimeErrors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      runtimeErrors.push(`console.error: ${msg.text()}`);
    }
  });
  page.setDefaultTimeout(15000);

  await page.goto(`${app}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${app}/dashboard`);
  await expect(page.getByRole('link', { name: /^(AI Assistant|AI)$/ }).first()).toBeVisible({
    timeout: 20000,
  });
  await page.getByRole('link', { name: /^(AI Assistant|AI)$/ }).first().click();
  await page.waitForURL(`${app}/ai-assistant`);

  const mockedDonePayload = {
    status: 'evidence',
    autoDiscovered: false,
    citations: [],
    generation: {
      mode: 'generated',
      status: 'completed',
      modelRevision: 'e2e-visual-blocks-fixture',
      provider: 'fixture',
      usedBackup: false,
      verification: {
        passed: true,
        scope: 'v2_independently_checked',
        v83Label: 'independently_checked',
        verifiedFormulaCount: 1,
        verifiedStepCount: 0,
      },
      blocks: [
        {
          type: 'text_block',
          provenance: 'general',
          text: 'Étude complète de $f(x) = \\frac{1}{x - 1}$ sur $\\mathbb{R} \\setminus \\{1\\}$.',
          citations: [],
        },
        {
          type: 'table_block',
          provenance: 'general',
          caption: 'Valeurs remarquables de $f(x)$',
          headers: ['$x$', '$f(x)$', 'Interprétation géométrique', 'Signe'],
          rows: [
            ['$-1$', '$-0.5$', 'Branche inférieure gauche', 'Négatif'],
            ['$0$', '$-1$', 'Ordonnée à l’origine', 'Négatif'],
            ['$2$', '$1$', 'Point symétrique par rapport à $(1,0)$', 'Positif'],
          ],
          align: ['center', 'center', 'left', 'center'],
          citations: [],
        },
        {
          type: 'variation_table_block',
          provenance: 'general',
          title: 'Tableau de variations de $f$',
          variable: '$x$',
          functionLabel: '$f(x)$',
          derivativeLabel: "$f'(x)$",
          points: [
            { x: '$-\\infty$', value: '$0$' },
            {
              x: '$1$',
              derivativeMark: '||',
              discontinuous: true,
              leftValue: '$-\\infty$',
              rightValue: '$+\\infty$',
            },
            { x: '$+\\infty$', value: '$0$' },
          ],
          intervals: [
            { derivativeSign: '-', trend: 'down' },
            { derivativeSign: '-', trend: 'down' },
          ],
          citations: [],
        },
        {
          type: 'plot_block',
          provenance: 'general',
          title: 'Courbe représentative de $f(x) = 1/(x - 1)$',
          xLabel: 'x',
          yLabel: 'f(x)',
          xDomain: [-3, 5],
          yDomain: [-4, 4],
          series: [
            {
              label: 'f(x) = 1/(x - 1)',
              tone: 'primary',
              style: 'solid',
              points: [
                [-3, -0.25],
                [-1, -0.5],
                [0, -1],
                [0.5, -2],
                null,
                [1.5, 2],
                [2, 1],
                [3, 0.5],
                [5, 0.25],
              ],
            },
          ],
          annotations: [
            { kind: 'vertical_asymptote', x: 1, label: 'x = 1' },
            { kind: 'horizontal_asymptote', y: 0, label: 'y = 0' },
            { kind: 'point', x: 2, y: 1, label: 'A(2, 1)' },
          ],
          citations: [],
        },
      ],
    },
  };

  await page.route('**/api/assistant/ask', async (route) => {
    const sse = `event: answer\ndata: ${JSON.stringify(mockedDonePayload)}\n\n`;
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
      body: sse,
    });
  });

  const composer = page.getByLabel('Ask about your course');
  await expect(composer).toBeVisible();
  await composer.fill('Étudie la fonction f(x) = 1/(x - 1) avec tableau de variations et courbe');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();

  const tableBlock = page.locator('[data-stem-block="table_block"]');
  const variationBlock = page.locator('[data-stem-block="variation_table_block"]');
  const plotBlock = page.locator('[data-stem-block="plot_block"]');

  await expect(tableBlock).toBeVisible();
  await expect(variationBlock).toBeVisible();
  await expect(plotBlock).toBeVisible();

  // Desktop WCAG & DOM semantics checks
  await expect(tableBlock.locator('th[scope="col"]')).toHaveCount(4);
  await expect(tableBlock.locator('[role="region"][tabindex="0"]')).toBeVisible();
  await expect(variationBlock.locator('th[scope="row"]')).toHaveCount(3);
  await expect(variationBlock.locator('.sr-only')).toHaveCount(2);

  const plotSvg = plotBlock.locator('svg[role="img"]');
  await expect(plotSvg).toBeVisible();
  const titleText = await plotSvg.locator('title').textContent();
  const descText = await plotSvg.locator('desc').textContent();
  assert.ok(titleText && titleText.includes('Courbe'), 'SVG title must describe the plot');
  assert.ok(descText && descText.includes('Cartesian plot'), 'SVG desc must describe axes and series');
  await expect(plotSvg.locator('path')).toHaveCount(2); // 2 branches split by null

  // Expand accessible coordinate disclosure
  const summary = plotBlock.locator('details summary');
  await summary.click();
  await expect(plotBlock.locator('details')).toHaveAttribute('open', '');
  await expect(plotBlock).toContainText('A(2, 1) (2, 1)');

  // Zero raw <script> tags inside rendered visual blocks
  const scriptCount = await page.locator('[data-stem-block] script').count();
  assert.equal(scriptCount, 0);

  // Desktop overflow check
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(desktopOverflow <= 1, `Desktop horizontal overflow detected: ${desktopOverflow}px`);

  // Mobile 375px layout, scroll-region containment, and SVG scaling
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(200);
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(mobileOverflow <= 1, `Mobile 375px horizontal overflow detected: ${mobileOverflow}px`);

  const plotBox = await plotSvg.boundingBox();
  assert.ok(plotBox && plotBox.width > 200 && plotBox.width <= 375, `Unexpected mobile SVG width: ${plotBox?.width}`);

  assert.deepEqual(cspViolations, [], `Unexpected CSP violations: ${cspViolations.join('; ')}`);
  assert.deepEqual(runtimeErrors, [], `Unexpected runtime errors: ${runtimeErrors.join('; ')}`);
});

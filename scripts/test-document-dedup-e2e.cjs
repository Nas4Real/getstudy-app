const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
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

function data({ data: value, error }) {
  if (error) throw error;
  return value;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makePdfBuffer(marker) {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${marker}\n%%EOF\n`,
    'utf8',
  );
}

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

function seedVerifiedIndexedDoc({ ownerId, docId, storageObjectId, storageVersion, sourceSha256 }) {
  psql(`
    begin;
    insert into document_internal.page_evidence (
      document_id, owner_id, storage_object_id, storage_version, source_sha256, pages
    ) values (
      '${docId}'::uuid,
      '${ownerId}'::uuid,
      '${storageObjectId}'::uuid,
      ${!storageVersion ? 'null' : `'${String(storageVersion).replace(/'/g, "''")}'`},
      '${sourceSha256}',
      '[{"page":1,"method":"embedded_text"}]'::jsonb
    )
    on conflict (document_id) do update set
      storage_object_id = excluded.storage_object_id,
      storage_version = excluded.storage_version,
      source_sha256 = excluded.source_sha256,
      pages = excluded.pages;

    insert into public.document_pdf_passages (
      owner_id, document_id, storage_object_id, storage_version,
      page_number, passage_number, passage, extraction_method
    ) values (
      '${ownerId}'::uuid,
      '${docId}'::uuid,
      '${storageObjectId}'::uuid,
      ${!storageVersion ? 'null' : `'${String(storageVersion).replace(/'/g, "''")}'`},
      1,
      1,
      'Suite numérique convergente et bornée.',
      'embedded_text'
    )
    on conflict (owner_id, document_id, page_number, passage_number) do nothing;
    commit;
  `);
}

async function setupBrowser(t) {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(api, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `dedup-e2e-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const { user } = data(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  t.after(async () => {
    const rows = data(await admin.from('documents').select('storage_path').eq('owner_id', user.id));
    if (rows.length) {
      await admin.storage.from('study-documents').remove(rows.map((r) => r.storage_path));
      await admin.from('documents').delete().eq('owner_id', user.id);
    }
    await admin.auth.admin.deleteUser(user.id);
  });

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  await page.exposeFunction('__reportCspViolation', (detail) => {
    errors.push('CSP violation: ' + detail);
  });
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (event) => {
      if (typeof window.__reportCspViolation === 'function') {
        window.__reportCspViolation(`${event.violatedDirective}:${event.blockedURI || 'inline'}`);
      }
    });
  });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /Content Security Policy|Refused to/i.test(msg.text())) {
      errors.push('CSP console error: ' + msg.text());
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

  return { page, admin, user, errors };
}

test('PR A E2E: renamed identical PDF attach, same-name distinct PDF upload, cancellation race, cross-tab delete revalidation, RPC 500 fail-open, keyboard & mobile layout', async (t) => {
  const { page, admin, user, errors } = await setupBrowser(t);
  const openUploadDialog = async () => {
    const uploadQuickBtn = page.getByRole('button', { name: /Upload PDF/ });
    if (await uploadQuickBtn.isVisible().catch(() => false)) {
      await uploadQuickBtn.click();
    } else {
      await page.getByRole('button', { name: /Attach/i }).first().click();
      await page.getByRole('button', { name: 'Upload', exact: true }).click();
    }
    const dialog = page.getByRole('dialog', { name: 'Upload Documents' });
    await expect(dialog).toBeVisible();
    return dialog;
  };

  // --- 1. Upload initial PDF and mark it worker-verified & indexed ---
  const pdfABytes = makePdfBuffer('suites-numeriques-original-v1');
  const pdfAHash = sha256Hex(pdfABytes);
  let dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'cours-suites.pdf',
    mimeType: 'application/pdf',
    buffer: pdfABytes,
  });
  await expect(dialog.getByText('Checking library…')).toHaveCount(0);
  await dialog.getByLabel('Title for cours-suites.pdf').fill('Suites Numériques');
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const initialDocs = data(
    await admin.from('documents').select('id,storage_path').eq('owner_id', user.id),
  );
  assert.equal(initialDocs.length, 1);
  const docA = initialDocs[0];
  const [sourceA] = data(
    await admin.rpc('get_document_index_source', { p_document_id: docA.id }),
  );
  seedVerifiedIndexedDoc({
    ownerId: user.id,
    docId: docA.id,
    storageObjectId: sourceA.storage_object_id,
    storageVersion: sourceA.storage_version,
    sourceSha256: pdfAHash,
  });

  // --- 2. Identical RENAMED PDF -> Verified badge + Attach existing (0 new DB rows) ---
  await page.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'copie-renommee-bac.pdf',
    mimeType: 'application/pdf',
    buffer: pdfABytes,
  });
  await expect(
    dialog.getByText('Already indexed · Ready to use: Suites Numériques'),
  ).toBeVisible();
  const attachBtn = dialog.getByRole('button', { name: 'Attach existing', exact: true });
  await expect(attachBtn).toBeVisible();
  await attachBtn.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Suites Numériques').first()).toBeVisible();

  const docsAfterAttach = data(
    await admin.from('documents').select('id').eq('owner_id', user.id),
  );
  assert.equal(docsAfterAttach.length, 1, 'Attach existing must not create a second documents row');

  // --- 3. Different PDF with IDENTICAL filename (cours-suites.pdf) -> no false match, uploads cleanly ---
  await page.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  const pdfBBytes = makePdfBuffer('cours-suites-different-content-v2');
  dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'cours-suites.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBBytes,
  });
  await expect(dialog.getByText('Checking library…')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Attach existing', exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/Already indexed|Possible duplicate/)).toHaveCount(0);
  await dialog.getByLabel('Title for cours-suites.pdf').fill('Suites V2');
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const docsAfterDistinct = data(
    await admin.from('documents').select('id').eq('owner_id', user.id),
  );
  assert.equal(docsAfterDistinct.length, 2, 'Distinct bytes with same filename must upload cleanly');

  // --- 4. Rapid file switching during hashing discards stale duplicate result ---
  await page.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  let releaseDelayedRpc = null;
  let delayedHits = 0;
  const delayRoute = async (route) => {
    delayedHits += 1;
    if (delayedHits === 1) {
      await new Promise((resolve) => {
        releaseDelayedRpc = resolve;
      });
    }
    await route.continue();
  };
  await page.route('**/rest/v1/rpc/find_owner_document_by_sha256', delayRoute);

  dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'rapid-switch-dup.pdf',
    mimeType: 'application/pdf',
    buffer: pdfABytes,
  });
  await expect.poll(() => delayedHits).toBe(1);
  // Remove queued duplicate file BEFORE its RPC resolves, then drop a brand-new file
  await dialog.getByRole('button', { name: 'Remove rapid-switch-dup.pdf' }).first().click();
  const pdfCBytes = makePdfBuffer('brand-new-after-rapid-switch');
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'nouveau-chapitre.pdf',
    mimeType: 'application/pdf',
    buffer: pdfCBytes,
  });
  releaseDelayedRpc();
  await expect(dialog.getByText('Checking library…')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Attach existing', exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/Already indexed|Possible duplicate/)).toHaveCount(0);
  await page.unroute('**/rest/v1/rpc/find_owner_document_by_sha256', delayRoute);
  await dialog.getByRole('button', { name: 'Close upload popup' }).click();
  await expect(dialog).toHaveCount(0);

  // --- 5. Mobile 375x812 layout & keyboard-only Enter activation on Attach existing ---
  await page.setViewportSize({ width: 375, height: 812 });
  dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'mobile-dup.pdf',
    mimeType: 'application/pdf',
    buffer: pdfABytes,
  });
  const mobileAttachBtn = dialog.getByRole('button', { name: 'Attach existing', exact: true });
  await expect(mobileAttachBtn).toBeVisible();
  const box = await mobileAttachBtn.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 375, `Attach existing overflowed 375px viewport: ${JSON.stringify(box)}`);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(scrollWidth <= 375, `Horizontal overflow detected on mobile viewport: scrollWidth=${scrollWidth}`);
  await mobileAttachBtn.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Suites Numériques').first()).toBeVisible();

  // Restore desktop viewport for remaining checks
  await page.setViewportSize({ width: 1440, height: 900 });

  // --- 6. Cross-tab deletion before clicking Attach existing -> blocks stale attach cleanly ---
  await page.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'cross-tab-deleted.pdf',
    mimeType: 'application/pdf',
    buffer: pdfABytes,
  });
  const staleAttachBtn = dialog.getByRole('button', { name: 'Attach existing', exact: true });
  await expect(staleAttachBtn).toBeVisible();

  // Simulate another tab deleting docA before student clicks Attach existing
  data(await admin.storage.from('study-documents').remove([docA.storage_path]));
  data(await admin.from('documents').delete().eq('id', docA.id));

  await staleAttachBtn.click();
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('alert').filter({ hasText: /no longer available/i }),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Attach existing', exact: true })).toHaveCount(0);
  // Ordinary upload still works right after stale suggestion is cleared
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // --- 7. Retry & attach failure (retry_limit_reached) stays open with alert and does not silently attach ---
  await page.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  const failedRetryMatchRoute = (route) =>
    route.fulfill({
      status: 200,
      json: [
        {
          document_id: docA.id,
          title: 'Failed Index Doc',
          file_name: 'failed-doc.pdf',
          index_status: 'failed',
          can_retry: true,
          hash_verified: true,
          storage_object_id: sourceA.storage_object_id,
          storage_version: sourceA.storage_version,
          created_at: new Date().toISOString(),
        },
      ],
    });
  const retryLimitRoute = (route) =>
    route.fulfill({ status: 200, json: { error: 'retry_limit_reached' } });
  await page.route('**/rest/v1/rpc/find_owner_document_by_sha256', failedRetryMatchRoute);
  await page.route('**/rest/v1/rpc/retry_document_index', retryLimitRoute);

  dialog = await openUploadDialog();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'retry-failed-dup.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBBytes,
  });
  const retryAttachBtn = dialog.getByRole('button', { name: 'Retry & attach', exact: true });
  await expect(retryAttachBtn).toBeVisible();
  await retryAttachBtn.click();
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('alert').filter({ hasText: /retry limit reached/i }),
  ).toBeVisible();
  await page.unroute('**/rest/v1/rpc/find_owner_document_by_sha256', failedRetryMatchRoute);
  await page.unroute('**/rest/v1/rpc/retry_document_index', retryLimitRoute);
  await dialog.getByRole('button', { name: 'Close upload popup' }).click();
  await expect(dialog).toHaveCount(0);

  // --- 8. Duplicate-check RPC 500 failure -> fails open cleanly and allows normal upload ---
  const fail500 = (route) =>
    route.fulfill({ status: 500, json: { message: 'Simulated dedup RPC outage' } });
  await page.route('**/rest/v1/rpc/find_owner_document_by_sha256', fail500);
  dialog = await openUploadDialog();
  const pdfDBytes = makePdfBuffer('fail-open-rpc-500-pdf');
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'fail-open.pdf',
    mimeType: 'application/pdf',
    buffer: pdfDBytes,
  });
  await expect(dialog.getByText('Checking library…')).toHaveCount(0);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.unroute('**/rest/v1/rpc/find_owner_document_by_sha256', fail500);

  assert.deepEqual(errors, []);
});

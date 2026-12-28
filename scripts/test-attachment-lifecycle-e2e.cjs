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

// Valid 1x1 white PNG
const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

function getStorageMeta(storagePath) {
  const raw = psql(`
    select json_build_object('id', id, 'version', coalesce(version, ''))::text
    from storage.objects
    where bucket_id = 'study-documents' and name = '${storagePath.replace(/'/g, "''")}'
    limit 1;
  `);
  assert.ok(raw, `expected storage.objects row for ${storagePath}`);
  return JSON.parse(raw);
}

function publishDocEvidence({ ownerId, docId, storagePath, sourceSha256, passage, method = 'embedded_text' }) {
  const meta = getStorageMeta(storagePath);
  const escVer = meta.version ? `'${meta.version.replace(/'/g, "''")}'` : 'null';
  const escPass = passage.replace(/'/g, "''");
  psql(`
    begin;
    delete from pgmq.q_getstudy_pdf_index where (message ->> 'document_id') = '${docId}';
    delete from document_internal.active_index_leases where document_id = '${docId}'::uuid;
    insert into document_internal.page_evidence (
      document_id, owner_id, storage_object_id, storage_version, source_sha256, pages
    ) values (
      '${docId}'::uuid,
      '${ownerId}'::uuid,
      '${meta.id}'::uuid,
      ${escVer},
      '${sourceSha256}',
      '[{"page":1,"width":595,"height":842,"rotation":0,"regions":[]}]'::jsonb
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
      '${meta.id}'::uuid,
      ${escVer},
      1,
      1,
      '${escPass}',
      '${method}'
    )
    on conflict (owner_id, document_id, page_number, passage_number) do update set
      passage = excluded.passage,
      extraction_method = excluded.extraction_method;
    commit;
  `);
}

async function setupBrowser(t) {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(api, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `attach-e2e-${randomUUID()}@example.com`;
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
    const del = await admin.auth.admin.deleteUser(user.id);
    if (del.error) psql(`delete from auth.users where id = '${user.id}'::uuid;`);
  });

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.setDefaultTimeout(15000);

  await page.goto(`${app}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${app}/dashboard`);

  const openAssistant = async (targetPage = page) => {
    await targetPage.goto(`${app}/ai-assistant`);
    await expect(targetPage.getByRole('button', { name: 'Attach file' })).toBeVisible({ timeout: 20000 });
  };
  await openAssistant(page);

  return { admin, user, browser, context, page, errors, openAssistant };
}

async function uploadViaSourcePicker(page, { name, mimeType, buffer }) {
  await page.getByRole('button', { name: 'Attach file' }).click();
  await expect(page.getByRole('heading', { name: 'Upload' })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType, buffer });
  await expect(page.getByText(name)).toBeVisible();
  const uploadBtn = page.getByRole('button', { name: /^Upload & attach$/i });
  await expect(uploadBtn).toBeVisible();
  await uploadBtn.click();
  await expect(page.getByRole('heading', { name: 'Upload' })).toBeHidden({ timeout: 15000 });
}

test('PR A2 10-scenario live browser attachment lifecycle E2E', async (t) => {
  const { admin, user, context, page, errors, openAssistant } = await setupBrowser(t);

  // Scenario 1: FR/AR/EN + LaTeX PDF upload -> ready -> 6-character question ("Q1 ??") succeeds (no bogus length warning)
  const pdf1Bytes = makePdfBuffer('scenario-1-multilingual-latex');
  await uploadViaSourcePicker(page, {
    name: 'Analyse_Suites_Bac.pdf',
    mimeType: 'application/pdf',
    buffer: pdf1Bytes,
  });
  const doc1 = data(
    await admin
      .from('documents')
      .select('id,storage_path')
      .eq('owner_id', user.id)
      .eq('file_name', 'Analyse_Suites_Bac.pdf')
      .single(),
  );
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'queued');

  publishDocEvidence({
    ownerId: user.id,
    docId: doc1.id,
    storagePath: doc1.storage_path,
    sourceSha256: sha256Hex(pdf1Bytes),
    passage: 'Théorème: Soit u_n = \\frac{1}{n}. النهاية تساوي 0. Limit equals 0.',
  });
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'ready', {
    timeout: 12000,
  });

  const askResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/api/assistant/ask') && res.request().method() === 'POST',
  );
  await page.getByLabel('Ask about your course').fill('Q1 ??');
  await page.getByRole('button', { name: 'Send message' }).click();
  const askRes = await askResponsePromise;
  assert.notEqual(askRes.status(), 400, '6-character question with attached PDF must not be rejected with HTTP 400');
  assert.notEqual(askRes.status(), 422, '6-character question with attached PDF must not be rejected with HTTP 422');
  await expect(page.getByText(/Check its length/i)).toHaveCount(0);

  // Scenario 2: Unicode / accented / Arabic filename upload & attach
  const pdfUnicodeBytes = makePdfBuffer('scenario-2-unicode');
  await uploadViaSourcePicker(page, {
    name: 'Séance_Équations_تفاضل.pdf',
    mimeType: 'application/pdf',
    buffer: pdfUnicodeBytes,
  });
  await expect(page.getByRole('main').getByText(/Séance Équations تفاضل/).first()).toBeVisible();

  // Scenario 3: Scanned image (PNG) OCR lifecycle queued -> indexing -> ready
  await uploadViaSourcePicker(page, {
    name: 'schema_bac.png',
    mimeType: 'image/png',
    buffer: MINIMAL_PNG,
  });
  const docImg = data(
    await admin
      .from('documents')
      .select('id,storage_path')
      .eq('owner_id', user.id)
      .eq('file_name', 'schema_bac.png')
      .single(),
  );
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'queued');
  // Simulate worker claiming the PNG -> indexing state
  psql(`
    update pgmq.q_getstudy_pdf_index
       set read_ct = 1, vt = clock_timestamp() + interval '120 seconds'
     where (message ->> 'document_id') = '${docImg.id}';
  `);
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'indexing', {
    timeout: 10000,
  });
  publishDocEvidence({
    ownerId: user.id,
    docId: docImg.id,
    storagePath: docImg.storage_path,
    sourceSha256: sha256Hex(MINIMAL_PNG),
    passage: 'Circuit RC: constante de temps tau = R * C.',
    method: 'ocr',
  });
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'ready', {
    timeout: 10000,
  });

  // Scenario 4: Detach & replace attachment cleanly
  await page.getByRole('button', { name: 'Remove attachment' }).click();
  await expect(page.getByTestId('attached-source-status')).toHaveCount(0);
  await page.getByRole('button', { name: 'Attach file' }).click();
  await page.getByRole('button', { name: /From your documents/i }).click();
  await page.getByRole('button', { name: /Analyse Suites Bac/i }).click();
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'ready');

  // Scenario 5: Delete attached document from another tab -> composer transitions to "removed"
  await admin.storage.from('study-documents').remove([doc1.storage_path]);
  await admin.from('documents').delete().eq('id', doc1.id);
  // Trigger visibility refresh as if student returned from the other tab
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'removed', {
    timeout: 10000,
  });
  await page.getByRole('button', { name: 'Remove attachment' }).click();

  // Scenario 6: Close browser tab immediately after upload -> durable queue job persists
  const tempPage = await context.newPage();
  await openAssistant(tempPage);
  const closeTabPdf = makePdfBuffer('scenario-6-close-tab');
  await uploadViaSourcePicker(tempPage, {
    name: 'CloseTab_Physics.pdf',
    mimeType: 'application/pdf',
    buffer: closeTabPdf,
  });
  await tempPage.close();
  const closeDoc = data(
    await admin
      .from('documents')
      .select('id,storage_path')
      .eq('owner_id', user.id)
      .eq('file_name', 'CloseTab_Physics.pdf')
      .single(),
  );
  const queuedAfterClose = Number(
    psql(`select count(*) from pgmq.q_getstudy_pdf_index where (message ->> 'document_id') = '${closeDoc.id}';`),
  );
  assert.equal(queuedAfterClose, 1, 'durable pgmq job must persist after browser tab closes immediately');

  // Scenario 7: Unsupported file type (.txt) -> "unsupported" ("Stored only") state
  await uploadViaSourcePicker(page, {
    name: 'notes_rapides.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Revision notes plain text', 'utf8'),
  });
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'unsupported', {
    timeout: 10000,
  });
  await page.getByRole('button', { name: 'Remove attachment' }).click();

  // Scenario 8: Duplicate detection for renamed identical file
  await page.getByRole('button', { name: 'Attach file' }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'schema_bac_copie.png',
    mimeType: 'image/png',
    buffer: MINIMAL_PNG,
  });
  await expect(page.getByRole('button', { name: /^Attach existing$/i }).first()).toBeVisible({ timeout: 10000 });
  await page.getByRole('button', { name: /^Attach existing$/i }).first().click();
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'ready');

  // Scenario 9: Failed archived job -> "failed" badge + 1-click inline Retry -> transitions back to "queued"
  const failPdf = makePdfBuffer('scenario-9-retry');
  await uploadViaSourcePicker(page, {
    name: 'Devoir_Chimie_Retry.pdf',
    mimeType: 'application/pdf',
    buffer: failPdf,
  });
  const failDoc = data(
    await admin
      .from('documents')
      .select('id,storage_path')
      .eq('owner_id', user.id)
      .eq('file_name', 'Devoir_Chimie_Retry.pdf')
      .single(),
  );
  psql(`
    do $$
    declare v_msg bigint;
    begin
      select msg_id into v_msg from pgmq.q_getstudy_pdf_index where (message ->> 'document_id') = '${failDoc.id}' limit 1;
      if v_msg is not null then
        perform pgmq.archive('getstudy_pdf_index', v_msg);
      end if;
    end $$;
  `);
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'failed', {
    timeout: 12000,
  });
  const retryBtn = page.getByRole('button', { name: 'Retry indexing attachment' });
  await expect(retryBtn).toBeVisible();
  await retryBtn.click();
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'queued', {
    timeout: 10000,
  });

  // Scenario 10: Worker crash / expired lease reclaim via claim_pdf_index_job_v4 -> recovers to ready
  psql(`
    delete from document_internal.active_index_leases;
    delete from pgmq.q_getstudy_pdf_index where (message ->> 'document_id') <> '${failDoc.id}';
  `);
  const crashedClaim = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v4('crashed-w', 60, 300, 1, 4) j;
      commit;
    `),
  );
  assert.equal(crashedClaim.document_id, failDoc.id);
  // Simulate container death: lease expires & vt passes
  psql(`
    update document_internal.active_index_leases set expires_at = clock_timestamp() - interval '5 seconds' where job_id = ${crashedClaim.job_id};
    update pgmq.q_getstudy_pdf_index set vt = clock_timestamp() - interval '5 seconds' where msg_id = ${crashedClaim.job_id};
  `);
  const recoveredClaim = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v4('recovery-w', 120, 600, 1, 4) j;
      commit;
    `),
  );
  assert.equal(recoveredClaim.document_id, failDoc.id);
  assert.equal(recoveredClaim.attempt, 2);
  const pubRecovered = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select public.publish_pdf_evidence_lease_v2(
        ${recoveredClaim.job_id},
        ${recoveredClaim.attempt},
        '${recoveredClaim.lease_token}'::uuid,
        '[{"page_number":1,"passage_number":1,"passage":"Réaction acide-base pH = pKa.","extraction_method":"embedded_text"}]'::jsonb,
        null,
        '${sha256Hex(failPdf)}',
        '[{"page":1,"width":595,"height":842,"rotation":0,"regions":[]}]'::jsonb,
        '[]'::jsonb,
        null,
        '[]'::jsonb,
        null
      )::text;
      commit;
    `),
  );
  assert.equal(pubRecovered.status, 'published');
  await expect(page.getByTestId('attached-source-status')).toHaveAttribute('data-attachment-state', 'ready', {
    timeout: 12000,
  });

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
});

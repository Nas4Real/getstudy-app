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

function seedIndexedPassages({ ownerId, docId, storageObjectId, storageVersion, sourceSha256 }) {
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
      'Théorème des suites monotones : toute suite croissante majorée converge vers sa borne supérieure.',
      'embedded_text'
    )
    on conflict (owner_id, document_id, page_number, passage_number) do nothing;
    commit;
  `);
}

async function setupStudentBrowser(t) {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(api, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `coach-e2e-${randomUUID()}@example.com`;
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

  // Seed Mathematics subject + real uploaded & indexed PDF document
  const mathSub = data(
    await admin
      .from('subjects')
      .insert({ owner_id: user.id, name: 'Mathematics', color: '#38BDF8', coefficient: 4 })
      .select('id, name')
      .single(),
  );
  const pdfBuf = makePdfBuffer(`suites-${randomUUID()}`);
  const pdfSha = sha256Hex(pdfBuf);
  const docRow = data(
    await admin
      .from('documents')
      .insert({
        owner_id: user.id,
        subject_id: mathSub.id,
        title: 'Suites Cours',
        file_name: 'suites-cours.pdf',
        category: 'course_notes',
        content_sha256: pdfSha,
      })
      .select('id, storage_path')
      .single(),
  );
  const uploadRes = await admin.storage
    .from('study-documents')
    .upload(docRow.storage_path, pdfBuf, { contentType: 'application/pdf', upsert: true });
  if (uploadRes.error) throw uploadRes.error;

  const objMeta = psql(`
    select id::text || '|' || coalesce(version, '')
    from storage.objects
    where bucket_id = 'study-documents' and name = '${docRow.storage_path}'
    limit 1;
  `);
  const [storageObjectId, storageVersion] = objMeta.split('|');
  seedIndexedPassages({
    ownerId: user.id,
    docId: docRow.id,
    storageObjectId,
    storageVersion,
    sourceSha256: pdfSha,
  });

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.setDefaultTimeout(20000);

  await page.goto(`${app}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${app}/dashboard`);
  await expect(page.getByRole('link', { name: /^(AI Assistant|AI)$/ }).first()).toBeVisible({
    timeout: 20000,
  });

  return { admin, user, mathSub, docRow, page, errors };
}

test('PR #6 Real Browser E2E + Live API: prerequisite PDF+6-char question, quiet coach card, 0 restored-pending, 409 conflict recovery, Memory toggle & 375px mobile', async (t) => {
  const { admin, user, mathSub, docRow, page, errors } = await setupStudentBrowser(t);

  // -------------------------------------------------------------------------
  // 1. Prerequisite Point 1: Real PDF attachment + 6-character question -> HTTP 200 + citations!
  // -------------------------------------------------------------------------
  const shortAskRes = await page.evaluate(
    async ({ documentId }) => {
      const res = await fetch('/api/assistant/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'suites', // exact 6-character query
          documentId,
          mode: 'auto',
          timeZone: 'Africa/Tunis',
        }),
      });
      return {
        status: res.status,
        cacheControl: res.headers.get('cache-control'),
        body: await res.json(),
      };
    },
    { documentId: docRow.id },
  );
  assert.equal(shortAskRes.status, 200, `Expected 200 for attached PDF + 6-char query, got ${JSON.stringify(shortAskRes)}`);
  assert.equal(shortAskRes.body.status, 'evidence');
  assert.ok(Array.isArray(shortAskRes.body.citations) && shortAskRes.body.citations.length >= 1);

  // -------------------------------------------------------------------------
  // 2. Live API security checks: strict unknown-field rejection, Cache-Control, 409 slot_conflict + alternativeOffer
  // -------------------------------------------------------------------------
  const coachAsk = await page.evaluate(
    async ({ documentId }) => {
      const res = await fetch('/api/assistant/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: "I'm too tired to continue this chapter, maybe another time",
          documentId,
          mode: 'auto',
          timeZone: 'Africa/Tunis',
        }),
      });
      return {
        status: res.status,
        cacheControl: res.headers.get('cache-control'),
        body: await res.json(),
      };
    },
    { documentId: docRow.id },
  );
  assert.equal(coachAsk.status, 200);
  assert.match(String(coachAsk.cacheControl || ''), /no-store/i);
  assert.equal(coachAsk.body.status, 'chat');
  assert.equal(coachAsk.body.proactiveOffer?.kind, 'mutation');
  assert.equal(coachAsk.body.proactiveOffer?.actionKind, 'create_session');
  assert.equal(coachAsk.body.proactiveOffer?.attachmentPreview?.fileName, 'suites-cours.pdf');
  const firstOfferId = coachAsk.body.proactiveOffer.offerId;

  // Reject unknown extra payload fields on /accept
  const tamperedRes = await page.evaluate(
    async ({ offerId }) => {
      const res = await fetch('/api/assistant/proactive/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId, payload: { title: 'Hacked' } }),
      });
      return { status: res.status, body: await res.json() };
    },
    { offerId: firstOfferId },
  );
  assert.equal(tamperedRes.status, 400);
  assert.equal(tamperedRes.body?.error?.code, 'unexpected_field');

  // Force a real slot_conflict by inserting an event at the offered slot -> 409 + fresh alternativeOffer!
  const offeredSlotRaw = psql(`
    select (payload_json->>'startsAt') || '|' || (payload_json->>'endsAt')
    from course_ai.proactive_coach_offers
    where id = '${firstOfferId}'::uuid;
  `);
  const [slotStart, slotEnd] = offeredSlotRaw.split('|');
  psql(`
    insert into public.calendar_events (owner_id, subject_id, title, kind, starts_at, ends_at, time_zone)
    values ('${user.id}'::uuid, '${mathSub.id}'::uuid, 'Sudden lab', 'university', '${slotStart}'::timestamptz, '${slotEnd}'::timestamptz, 'Africa/Tunis');
  `);

  const conflictRes = await page.evaluate(
    async ({ offerId }) => {
      const res = await fetch('/api/assistant/proactive/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId, includeAttachment: true }),
      });
      return {
        status: res.status,
        cacheControl: res.headers.get('cache-control'),
        body: await res.json(),
      };
    },
    { offerId: firstOfferId },
  );
  assert.equal(conflictRes.status, 409);
  assert.match(String(conflictRes.cacheControl || ''), /no-store/i);
  assert.equal(conflictRes.body?.error?.code, 'slot_conflict');
  assert.equal(conflictRes.body?.alternativeOffer?.kind, 'mutation');
  assert.notEqual(conflictRes.body.alternativeOffer.offerId, firstOfferId);

  // Accept the fresh server-authorized alternativeOffer -> 200 + event & PDF link committed!
  const altAcceptRes = await page.evaluate(
    async ({ offerId }) => {
      const res = await fetch('/api/assistant/proactive/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId, includeAttachment: true }),
      });
      return { status: res.status, body: await res.json() };
    },
    { offerId: conflictRes.body.alternativeOffer.offerId },
  );
  assert.equal(altAcceptRes.status, 200);
  assert.equal(altAcceptRes.body?.receipt?.attachmentStatus, 'attached');

  // Verify ZERO pending rows leaked into public.ai_action_proposals!
  const leakedPending = Number(
    psql(`select count(*) from public.ai_action_proposals where owner_id = '${user.id}'::uuid and status = 'pending';`),
  );
  assert.equal(leakedPending, 0, 'Proactive coach must NEVER leave pending rows in public.ai_action_proposals');

  // -------------------------------------------------------------------------
  // 3. Real Browser UI flow on /ai-assistant + 375px mobile + Memory toggle!
  // -------------------------------------------------------------------------
  // Reset pacing cooldown so the UI test gets a fresh inline suggestion immediately
  psql(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${user.id}'::uuid;`);

  await page.goto(`${app}/ai-assistant`);
  const composer = page.getByLabel('Ask about your course');
  await expect(composer).toBeVisible({ timeout: 20000 });

  await composer.fill("I'm too tired to continue Mathematics, maybe another time");
  await composer.press('Enter');

  const card = page.getByTestId('proactive-offer-card').first();
  await expect(card).toBeVisible({ timeout: 20000 });

  // Mobile 375px viewport check: zero horizontal overflow & >= 44px CTA touch target!
  await page.setViewportSize({ width: 375, height: 812 });
  const mobileMetrics = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
    const btn = document.querySelector('[data-testid="proactive-offer-accept"]');
    const rect = btn ? btn.getBoundingClientRect() : null;
    return { docOverflow, ctaHeight: rect ? rect.height : 0 };
  });
  assert.equal(mobileMetrics.docOverflow, false, 'Mobile 375px must have zero horizontal overflow');
  assert.ok(mobileMetrics.ctaHeight >= 44, `Primary CTA touch target must be >= 44px, got ${mobileMetrics.ctaHeight}`);

  // Restore desktop viewport, click Schedule via keyboard Enter, and confirm!
  await page.setViewportSize({ width: 1440, height: 900 });
  const acceptBtn = page.getByTestId('proactive-offer-accept').first();
  await acceptBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('proactive-offer-confirmed').first()).toBeVisible({ timeout: 15000 });

  // Reload /ai-assistant -> verify ZERO restored-pending banner appears!
  await page.reload();
  await expect(composer).toBeVisible({ timeout: 20000 });
  await expect(page.getByText(/Pending actions/i)).toHaveCount(0);

  // Open Memory drawer -> toggle Proactive study suggestions Off -> reload -> stays Off -> toggle On!
  await page.getByRole('button', { name: /Memory/i }).first().click();
  const toggleBtn = page.getByTestId('toggle-proactive-suggestions');
  await expect(toggleBtn).toBeVisible({ timeout: 10000 });
  await expect(toggleBtn).toHaveAttribute('aria-checked', 'true');
  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute('aria-checked', 'false', { timeout: 10000 });

  await page.reload();
  await expect(composer).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: /Memory/i }).first().click();
  await expect(page.getByTestId('toggle-proactive-suggestions')).toHaveAttribute('aria-checked', 'false', {
    timeout: 10000,
  });
  await page.getByTestId('toggle-proactive-suggestions').click();
  await expect(page.getByTestId('toggle-proactive-suggestions')).toHaveAttribute('aria-checked', 'true', {
    timeout: 10000,
  });

  assert.deepEqual(errors, [], `Unexpected browser runtime errors: ${errors.join('; ')}`);
});

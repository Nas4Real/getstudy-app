import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import {
  execTargetPsqlSync,
  readVerifiedSupabaseStatus,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

const target = resolveLocalTestTarget();

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function fakePdfBytes(marker) {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${marker}\n%%EOF\n`,
    'utf8',
  );
}

function data({ data: value, error }) {
  if (error) throw error;
  return value;
}

async function createAuthedUser(t, admin, anonKey, prefix) {
  const email = `${prefix}-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const { user } = data(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  const client = createClient(target.apiUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  data(await client.auth.signInWithPassword({ email, password }));

  t.after(async () => {
    const docs = data(await admin.from('documents').select('storage_path').eq('owner_id', user.id));
    if (docs.length > 0) {
      await admin.storage.from('study-documents').remove(docs.map((d) => d.storage_path));
      await admin.from('documents').delete().eq('owner_id', user.id);
    }
    const del = await admin.auth.admin.deleteUser(user.id);
    if (del.error) {
      psql(`delete from auth.users where id = '${user.id}'::uuid;`);
    }
  });

  return { user, client };
}

async function uploadPdf(client, title, marker) {
  const row = data(
    await client
      .from('documents')
      .insert({ title, file_name: `${title}.pdf`, category: 'course_notes' })
      .select('id,storage_path')
      .single(),
  );
  const bytes = fakePdfBytes(marker);
  const up = await client.storage.from('study-documents').upload(row.storage_path, new Blob([bytes], { type: 'application/pdf' }), {
    contentType: 'application/pdf',
    upsert: false,
  });
  if (up.error) throw up.error;
  return { ...row, sha256: sha256Hex(bytes), byteLength: bytes.length };
}

test('PR A2 negative security: getstudy_pdf_indexer cannot access auth, course_ai, student tables, storage, or unleased RPCs', () => {
  const deniedChecks = [
    ['auth_users_select', 'select count(*) from auth.users'],
    ['course_ai_ledger_select', 'select count(*) from course_ai.ledger_attempts'],
    ['course_ai_controls_update', "update course_ai.emergency_controls set disabled = true where control_key = 'global_ai_disabled'"],
    ['public_documents_select', 'select count(*) from public.documents'],
    ['public_tasks_select', 'select count(*) from public.tasks'],
    ['public_passages_select', 'select count(*) from public.document_pdf_passages'],
    ['storage_objects_select', 'select count(*) from storage.objects'],
    ['unleased_get_source', "select * from public.get_document_index_source('00000000-0000-4000-8000-000000000001'::uuid)"],
    ['legacy_claim_v1', 'select * from public.claim_pdf_index_job()'],
    ['legacy_claim_v2', 'select * from public.claim_pdf_index_job_v2()'],
    ['unleased_replace_passages', "select public.replace_document_pdf_passages('00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000002'::uuid, 'v1', '[]'::jsonb)"],
  ];

  for (const [label, stmt] of deniedChecks) {
    const out = psql(`
      do $$
      begin
        set local role getstudy_pdf_indexer;
        execute ${dollarQuote(stmt)};
        raise exception 'UNEXPECTED_SUCCESS:${label}';
      exception
        when insufficient_privilege then
          raise notice 'DENIED_OK:${label}';
      end $$;
    `);
    assert.ok(!out.includes(`UNEXPECTED_SUCCESS:${label}`), `getstudy_pdf_indexer must be denied: ${label}`);
  }

  // Verify explicit privilege catalog denies execute on get_document_index_source and allows lease RPCs
  const privs = JSON.parse(
    psql(`
      select json_build_object(
        'claim_v4', has_function_privilege('getstudy_pdf_indexer', 'public.claim_pdf_index_job_v4(text,integer,integer,integer,integer)', 'EXECUTE'),
        'source_lease', has_function_privilege('getstudy_pdf_indexer', 'public.get_document_index_source_lease(bigint,integer,uuid)', 'EXECUTE'),
        'unleased_source', has_function_privilege('getstudy_pdf_indexer', 'public.get_document_index_source(uuid)', 'EXECUTE'),
        'auth_claim_v4', has_function_privilege('authenticated', 'public.claim_pdf_index_job_v4(text,integer,integer,integer,integer)', 'EXECUTE'),
        'auth_source_lease', has_function_privilege('authenticated', 'public.get_document_index_source_lease(bigint,integer,uuid)', 'EXECUTE')
      )::text;
    `),
  );
  assert.deepEqual(privs, {
    claim_v4: true,
    source_lease: true,
    unleased_source: false,
    auth_claim_v4: false,
    auth_source_lease: false,
  });
});

function dollarQuote(str) {
  return `$q$${str}$q$`;
}

test('PR A2 fair scheduling, bounded concurrency, least-privilege E2E publish, exponential retry backoff, and queue-age alert', async (t) => {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(target.apiUrl, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Drain any stale pre-existing queue items cleanly before testing deterministic fairness
  psql(`
    delete from document_internal.active_index_leases;
    delete from pgmq.q_getstudy_pdf_index;
  `);

  const ownerA = await createAuthedUser(t, admin, status.ANON_KEY, 'fair-a');
  const ownerB = await createAuthedUser(t, admin, status.ANON_KEY, 'fair-b');

  // Owner A enqueues 2 PDFs first, then Owner B enqueues 1 PDF
  const docA1 = await uploadPdf(ownerA.client, 'A-doc-1', 'a-1');
  const docA2 = await uploadPdf(ownerA.client, 'A-doc-2', 'a-2');
  const docB1 = await uploadPdf(ownerB.client, 'B-doc-1', 'b-1');

  // 1. Claim #1 as getstudy_pdf_indexer (max_owner=1, max_global=2) -> gets Owner A's first PDF
  const claim1 = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select coalesce((select to_jsonb(j)::text from public.claim_pdf_index_job_v4('w-1', 120, 600, 1, 2) j), 'null');
      commit;
    `),
  );
  assert.ok(claim1 && claim1.document_id === docA1.id, 'first fair claim should take oldest Owner A doc');

  // 2. Claim #2 as getstudy_pdf_indexer (max_owner=1, max_global=2) -> MUST take Owner B's doc (Owner A capped at 1!)
  const claim2 = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select coalesce((select to_jsonb(j)::text from public.claim_pdf_index_job_v4('w-2', 120, 600, 1, 2) j), 'null');
      commit;
    `),
  );
  assert.ok(claim2 && claim2.document_id === docB1.id, 'second fair claim must serve Owner B instead of starving behind Owner A');

  // 3. Claim #3 (max_global=2) -> MUST return null (global concurrency cap reached!)
  const claim3 = psql(`
    begin;
    set local role getstudy_pdf_indexer;
    select coalesce((select to_jsonb(j)::text from public.claim_pdf_index_job_v4('w-3', 120, 600, 1, 2) j), 'null');
    commit;
  `);
  assert.equal(claim3, 'null', 'third concurrent claim must respect max_global_concurrent=2');

  // 4. Lease-fenced source resolution: wrong token denied, right token returns exact document
  const badSrc = psql(`
    begin;
    set local role getstudy_pdf_indexer;
    select count(*) from public.get_document_index_source_lease(${claim1.job_id}, ${claim1.attempt}, '${randomUUID()}'::uuid);
    commit;
  `);
  assert.equal(badSrc, '0', 'wrong lease_token must not resolve storage path');

  const goodSrc = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select to_jsonb(s)::text from public.get_document_index_source_lease(${claim1.job_id}, ${claim1.attempt}, '${claim1.lease_token}'::uuid) s;
      commit;
    `),
  );
  assert.equal(goodSrc.document_id, docA1.id);
  assert.equal(goodSrc.storage_path, docA1.storage_path);

  // 5. Publish docA1 atomically AS getstudy_pdf_indexer!
  const pubRes = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select public.publish_pdf_evidence_lease_v2(
        ${claim1.job_id},
        ${claim1.attempt},
        '${claim1.lease_token}'::uuid,
        '[{"page_number":1,"passage_number":1,"passage":"Théorème de Rolle.","extraction_method":"embedded_text"}]'::jsonb,
        null,
        '${docA1.sha256}',
        '[{"page":1,"width":595,"height":842,"rotation":0,"regions":[]}]'::jsonb,
        '[]'::jsonb,
        null,
        '[]'::jsonb,
        null
      )::text;
      commit;
    `),
  );
  assert.equal(pubRes.status, 'published');
  assert.equal(pubRes.indexed_count, 1);

  // 6. Exponential retry backoff on claim2 (Owner B's doc):
  //    Attempt 1 retry -> vt pushed >= 50s ahead AND active lease slot expired (fencing old attempt)
  const retry1 = psql(`
    begin;
    set local role getstudy_pdf_indexer;
    select public.finish_pdf_index_lease(${claim2.job_id}, 1, '${claim2.lease_token}'::uuid, 'retry');
    commit;
  `);
  assert.equal(retry1, 't');
  const vt1Delta = Number(
    psql(`select extract(epoch from (vt - clock_timestamp()))::numeric(10,1) from pgmq.q_getstudy_pdf_index where msg_id = ${claim2.job_id};`),
  );
  assert.ok(vt1Delta >= 45 && vt1Delta <= 75, `expected ~60s exponential backoff after attempt 1, got ${vt1Delta}s`);

  // F1 regression: claiming another job (docA2) while claim2 is in backoff MUST NOT reap claim2's
  // lease fence row, so legacy non-token RPCs stay strictly fenced out during backoff!
  const claimOther = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v4('w-fence', 120, 600, 1, 2) j;
      commit;
    `),
  );
  assert.equal(claimOther.document_id, docA2.id);
  const fenceStillPresent = Number(
    psql(`select count(*) from document_internal.active_index_leases where job_id = ${claim2.job_id};`),
  );
  assert.equal(fenceStillPresent, 1, 'backoff lease fence row must NOT be reaped while q.vt > now');
  const legacyFencedDuringBackoff = psql(`
    select public.finish_pdf_index_job(${claim2.job_id}, 1, 'done');
  `);
  assert.equal(legacyFencedDuringBackoff, 'f', 'legacy finish_pdf_index_job must stay fenced during backoff');
  // Release claimOther cleanly before continuing attempt 2 test on claim2
  psql(`
    begin;
    set local role getstudy_pdf_indexer;
    select public.finish_pdf_index_lease(${claimOther.job_id}, ${claimOther.attempt}, '${claimOther.lease_token}'::uuid, 'done');
    commit;
  `);

  // Fast-forward vt for attempt 2, claim, retry -> expect ~300s backoff
  psql(`update pgmq.q_getstudy_pdf_index set vt = clock_timestamp() - interval '1 second' where msg_id = ${claim2.job_id};`);
  const claim2a2 = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v4('w-2', 120, 600, 1, 2) j;
      commit;
    `),
  );
  assert.equal(claim2a2.attempt, 2);
  assert.equal(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select public.finish_pdf_index_lease(${claim2a2.job_id}, 2, '${claim2a2.lease_token}'::uuid, 'retry');
      commit;
    `),
    't',
  );
  const vt2Delta = Number(
    psql(`select extract(epoch from (vt - clock_timestamp()))::numeric(10,1) from pgmq.q_getstudy_pdf_index where msg_id = ${claim2a2.job_id};`),
  );
  assert.ok(vt2Delta >= 280 && vt2Delta <= 320, `expected ~300s exponential backoff after attempt 2, got ${vt2Delta}s`);

  // Attempt 3 retry -> archived into terminal failed state
  psql(`update pgmq.q_getstudy_pdf_index set vt = clock_timestamp() - interval '1 second' where msg_id = ${claim2a2.job_id};`);
  const claim2a3 = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v4('w-2', 120, 600, 1, 2) j;
      commit;
    `),
  );
  assert.equal(claim2a3.attempt, 3);
  assert.equal(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select public.finish_pdf_index_lease(${claim2a3.job_id}, 3, '${claim2a3.lease_token}'::uuid, 'retry');
      commit;
    `),
    't',
  );
  const archivedCnt = Number(
    psql(`select count(*) from pgmq.a_getstudy_pdf_index where msg_id = ${claim2a3.job_id};`),
  );
  assert.equal(archivedCnt, 1, 'attempt 3 retry must archive job to terminal failed state');

  // 7. Queue-age alert test in get_pdf_index_health()
  const docAlert = await uploadPdf(ownerA.client, 'A-alert', 'a-alert');
  psql(`update pgmq.q_getstudy_pdf_index set enqueued_at = clock_timestamp() - interval '20 minutes' where (message ->> 'document_id') = '${docAlert.id}';`);
  const health = JSON.parse(
    psql(`
      begin;
      set local role getstudy_pdf_indexer;
      select public.get_pdf_index_health()::text;
      commit;
    `),
  );
  assert.equal(health.ingestion_enabled, true);
  assert.equal(health.queue.queue_age_alert, true);
  assert.ok(health.queue.oldest_queued_age_seconds >= 900);
});

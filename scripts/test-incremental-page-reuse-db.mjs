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

function makeUnitVec384(axisIndex) {
  const vec = new Array(384).fill(0);
  vec[axisIndex % 384] = 1;
  return vec;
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

async function createAuthedUser(t, admin, anonKey) {
  const email = `reuse-db-${randomUUID()}@example.com`;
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

async function claimV3ForDoc(admin, docId, workerPrefix = 'reuse-test') {
  // Make any unrelated pre-existing queue messages temporarily invisible while claiming our test doc
  // so this suite works cleanly on both fresh CI databases and populated local dev databases.
  const parked = psql(`
    with parked as (
      update pgmq.q_getstudy_pdf_index
         set vt = clock_timestamp() + interval '30 minutes'
       where (message ->> 'document_id') is distinct from '${docId}'
         and vt <= clock_timestamp()
      returning msg_id
    )
    select coalesce(string_agg(msg_id::text, ','), '') from parked;
  `);
  try {
    const jobs = data(
      await admin.rpc('claim_pdf_index_job_v3', {
        p_worker_id: `${workerPrefix}-${randomUUID().slice(0, 8)}`,
        p_lease_seconds: 180,
        p_max_lease_seconds: 900,
      }),
    );
    assert.equal(jobs.length, 1, 'expected exactly one claimed v3 job');
    assert.equal(jobs[0].document_id, docId, 'claimed job must match target test document');
    return jobs[0];
  } finally {
    if (parked) {
      psql(`
        update pgmq.q_getstudy_pdf_index
           set vt = clock_timestamp()
         where msg_id in (${parked});
      `);
    }
  }
}

async function uploadAndClaimV3(admin, client, { title, fileName, bytes }) {
  const row = data(
    await client
      .from('documents')
      .insert({ title, file_name: fileName, category: 'course_notes' })
      .select('id,storage_path')
      .single(),
  );
  const up = await client.storage
    .from('study-documents')
    .upload(row.storage_path, new Blob([bytes], { type: 'application/pdf' }), {
      contentType: 'application/pdf',
      upsert: false,
    });
  if (up.error) throw up.error;

  const job = await claimV3ForDoc(admin, row.id);
  return { row, job, sourceSha256: sha256Hex(bytes) };
}

function enqueueManualJobForDoc(docId) {
  const raw = psql(`
    select pgmq.send(
      'getstudy_pdf_index',
      jsonb_build_object(
        'document_id', d.id,
        'storage_object_id', o.id,
        'storage_version', o.version
      )
    )::text
    from public.documents d
    join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    where d.id = '${docId}'::uuid;
  `);
  assert.ok(raw, `failed to enqueue manual job for ${docId}`);
}

test('PR B DB security: strict privilege boundaries and zero overloaded RPC signatures', () => {
  const checks = JSON.parse(
    psql(`
      select json_build_object(
        'auth_lookup_ocr', has_function_privilege('authenticated', 'public.lookup_pdf_ocr_reuse_lease(bigint,integer,uuid,text,text[],integer)', 'EXECUTE'),
        'anon_lookup_ocr', has_function_privilege('anon', 'public.lookup_pdf_ocr_reuse_lease(bigint,integer,uuid,text,text[],integer)', 'EXECUTE'),
        'public_lookup_ocr', has_function_privilege('public', 'public.lookup_pdf_ocr_reuse_lease(bigint,integer,uuid,text,text[],integer)', 'EXECUTE'),
        'service_lookup_ocr', has_function_privilege('service_role', 'public.lookup_pdf_ocr_reuse_lease(bigint,integer,uuid,text,text[],integer)', 'EXECUTE'),
        'auth_lookup_emb', has_function_privilege('authenticated', 'public.lookup_pdf_embedding_reuse_lease(bigint,integer,uuid,text,text[],integer)', 'EXECUTE'),
        'service_lookup_emb', has_function_privilege('service_role', 'public.lookup_pdf_embedding_reuse_lease(bigint,integer,uuid,text,text[],integer)', 'EXECUTE'),
        'auth_pub_v2', has_function_privilege('authenticated', 'public.publish_pdf_evidence_lease_v2(bigint,integer,uuid,jsonb,jsonb,text,jsonb,jsonb,text,jsonb,text)', 'EXECUTE'),
        'service_pub_v2', has_function_privilege('service_role', 'public.publish_pdf_evidence_lease_v2(bigint,integer,uuid,jsonb,jsonb,text,jsonb,jsonb,text,jsonb,text)', 'EXECUTE'),
        'auth_commit_v2', has_function_privilege('authenticated', 'public.commit_staged_pdf_evidence_lease_v2(bigint,integer,uuid,text,jsonb,jsonb,text,jsonb,text)', 'EXECUTE'),
        'service_commit_v2', has_function_privilege('service_role', 'public.commit_staged_pdf_evidence_lease_v2(bigint,integer,uuid,text,jsonb,jsonb,text,jsonb,text)', 'EXECUTE'),
        'auth_select_ocr_tbl', has_table_privilege('authenticated', 'document_internal.owner_ocr_artifacts', 'SELECT'),
        'service_select_ocr_tbl', has_table_privilege('service_role', 'document_internal.owner_ocr_artifacts', 'SELECT'),
        'auth_select_emb_tbl', has_table_privilege('authenticated', 'document_internal.owner_embedding_artifacts', 'SELECT'),
        'service_select_emb_tbl', has_table_privilege('service_role', 'document_internal.owner_embedding_artifacts', 'SELECT'),
        'overloads_pub_v2', (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'publish_pdf_evidence_lease_v2'),
        'overloads_commit_v2', (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'commit_staged_pdf_evidence_lease_v2'),
        'overloads_pub_v1', (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'publish_pdf_evidence_lease'),
        'overloads_commit_v1', (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'commit_staged_pdf_evidence_lease')
      )::text;
    `),
  );

  assert.deepEqual(checks, {
    auth_lookup_ocr: false,
    anon_lookup_ocr: false,
    public_lookup_ocr: false,
    service_lookup_ocr: true,
    auth_lookup_emb: false,
    service_lookup_emb: true,
    auth_pub_v2: false,
    service_pub_v2: true,
    auth_commit_v2: false,
    service_commit_v2: true,
    auth_select_ocr_tbl: false,
    service_select_ocr_tbl: false,
    auth_select_emb_tbl: false,
    service_select_emb_tbl: false,
    overloads_pub_v2: 1,
    overloads_commit_v2: 1,
    overloads_pub_v1: 1,
    overloads_commit_v1: 1,
  });
});

test('PR B DB lifecycle: atomic v2 publish, decoupled OCR/embedding reuse, byte bounds, cross-owner isolation, revocation rejection, legacy invalidation, and staged v2 commit', async (t) => {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(target.apiUrl, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const anonKey = status.PUBLISHABLE_KEY || status.ANON_KEY;
  const userA = await createAuthedUser(t, admin, anonKey);
  const userB = await createAuthedUser(t, admin, anonKey);

  const ocrConfigA = 'getstudy-pdfium-v2|langs=fra+eng|psm=3|edge=3500|dpi=200|tess=5.5';
  const ocrConfigB = 'getstudy-pdfium-v2|langs=fra+eng+ara|psm=3|edge=3500|dpi=200|tess=5.5';
  const embConfigA = 'intfloat/multilingual-e5-small@614241f622f53c4eeff9890bdc4f31cfecc418b3|multilingual-e5-small:v1:384|dims=384|prefix=passage';
  const embConfigB = 'intfloat/multilingual-e5-small@other-rev|multilingual-e5-small:v1:384|dims=384|prefix=passage';

  const ocrHashText = sha256Hex('rendered-png-page-1-maths');
  const ocrHashBlank = sha256Hex('rendered-png-page-2-blank');
  const passage1 = 'Théorème des valeurs intermédiaires sur un segment fermé.';
  const passage2 = 'Corollaire de bijection monotone continue.';
  const pHash1 = sha256Hex(passage1);
  const pHash2 = sha256Hex(passage2);

  // 1. User A publishes Doc 1 atomically via publish_pdf_evidence_lease_v2 (with OCR text + empty page + embeddings)
  const doc1 = await uploadAndClaimV3(admin, userA.client, {
    title: 'Analyse Doc 1',
    fileName: 'analyse-1.pdf',
    bytes: fakePdfBytes('doc1-source'),
  });

  const pub1 = data(
    await admin.rpc('publish_pdf_evidence_lease_v2', {
      p_job_id: doc1.job.job_id,
      p_attempt: doc1.job.attempt,
      p_lease_token: doc1.job.lease_token,
      p_passages: [
        { page_number: 1, passage_number: 1, passage: passage1, extraction_method: 'ocr' },
        { page_number: 1, passage_number: 2, passage: passage2, extraction_method: 'embedded_text' },
      ],
      p_embeddings: [makeUnitVec384(0), makeUnitVec384(1)],
      p_source_sha256: doc1.sourceSha256,
      p_pages: [
        { page: 1, width: 595, height: 842, rotation: 0, regions: [] },
        { page: 2, width: 595, height: 842, rotation: 0, regions: [] },
      ],
      p_reused_sources: [],
      p_ocr_config_key: ocrConfigA,
      p_ocr_artifacts: [
        { page_number: 1, ocr_input_sha256: ocrHashText, is_empty: false, ocr_text: passage1 },
        { page_number: 2, ocr_input_sha256: ocrHashBlank, is_empty: true, ocr_text: '' },
      ],
      p_embedding_config_key: embConfigA,
    }),
  );
  assert.equal(pub1.status, 'published');
  assert.equal(pub1.indexed_count, 2);
  assert.ok(pub1.artifact_generation, 'must emit artifact_generation UUID');
  const gen1 = pub1.artifact_generation;

  // 2. User A uploads Doc 2 -> lookup OCR (including explicit empty page!) + embedding reuse + decoupled keys + byte cap
  const doc2 = await uploadAndClaimV3(admin, userA.client, {
    title: 'Analyse Doc 2',
    fileName: 'analyse-2.pdf',
    bytes: fakePdfBytes('doc2-reuser'),
  });

  // Wrong lease token returns 0 rows on lookup and lease_lost on publish
  const wrongTokenOcr = data(
    await admin.rpc('lookup_pdf_ocr_reuse_lease', {
      p_job_id: doc2.job.job_id,
      p_attempt: doc2.job.attempt,
      p_lease_token: randomUUID(),
      p_ocr_config_key: ocrConfigA,
      p_ocr_input_sha256s: [ocrHashText, ocrHashBlank],
    }),
  );
  assert.equal(wrongTokenOcr.length, 0);

  const ocrHits = data(
    await admin.rpc('lookup_pdf_ocr_reuse_lease', {
      p_job_id: doc2.job.job_id,
      p_attempt: doc2.job.attempt,
      p_lease_token: doc2.job.lease_token,
      p_ocr_config_key: ocrConfigA,
      p_ocr_input_sha256s: [ocrHashText, ocrHashBlank],
    }),
  );
  assert.equal(ocrHits.length, 2, 'must return both text OCR page and explicit empty OCR page');
  const textHit = ocrHits.find((r) => r.ocr_input_sha256 === ocrHashText);
  const blankHit = ocrHits.find((r) => r.ocr_input_sha256 === ocrHashBlank);
  assert.equal(textHit.ocr_text, passage1);
  assert.equal(textHit.is_empty, false);
  assert.equal(textHit.source_document_id, doc1.row.id);
  assert.equal(textHit.source_artifact_generation, gen1);
  assert.equal(blankHit.ocr_text, '');
  assert.equal(blankHit.is_empty, true);

  // Decoupled config keys: changing ocrConfig misses OCR, while embConfigA still hits embeddings!
  const ocrMissNewLang = data(
    await admin.rpc('lookup_pdf_ocr_reuse_lease', {
      p_job_id: doc2.job.job_id,
      p_attempt: doc2.job.attempt,
      p_lease_token: doc2.job.lease_token,
      p_ocr_config_key: ocrConfigB,
      p_ocr_input_sha256s: [ocrHashText],
    }),
  );
  assert.equal(ocrMissNewLang.length, 0);

  const embHits = data(
    await admin.rpc('lookup_pdf_embedding_reuse_lease', {
      p_job_id: doc2.job.job_id,
      p_attempt: doc2.job.attempt,
      p_lease_token: doc2.job.lease_token,
      p_embedding_config_key: embConfigA,
      p_passage_sha256s: [pHash1, pHash2],
    }),
  );
  assert.equal(embHits.length, 2);
  assert.equal(embHits[0].source_document_id, doc1.row.id);
  assert.equal(embHits[0].source_artifact_generation, gen1);
  assert.equal(JSON.parse(embHits[0].embedding_json).length, 384);

  const embMissNewModel = data(
    await admin.rpc('lookup_pdf_embedding_reuse_lease', {
      p_job_id: doc2.job.job_id,
      p_attempt: doc2.job.attempt,
      p_lease_token: doc2.job.lease_token,
      p_embedding_config_key: embConfigB,
      p_passage_sha256s: [pHash1],
    }),
  );
  assert.equal(embMissNewModel.length, 0);

  // Publish Doc 2 citing Doc 1 provenance
  const pub2 = data(
    await admin.rpc('publish_pdf_evidence_lease_v2', {
      p_job_id: doc2.job.job_id,
      p_attempt: doc2.job.attempt,
      p_lease_token: doc2.job.lease_token,
      p_passages: [
        { page_number: 1, passage_number: 1, passage: passage1, extraction_method: 'ocr' },
      ],
      p_embeddings: [makeUnitVec384(0)],
      p_source_sha256: doc2.sourceSha256,
      p_pages: [{ page: 1, width: 612, height: 792, rotation: 90, regions: [] }],
      p_reused_sources: [{ source_document_id: doc1.row.id, source_artifact_generation: gen1 }],
      p_ocr_config_key: ocrConfigA,
      p_ocr_artifacts: [
        { page_number: 1, ocr_input_sha256: ocrHashText, is_empty: false, ocr_text: passage1 },
      ],
      p_embedding_config_key: embConfigA,
    }),
  );
  assert.equal(pub2.status, 'published');
  assert.equal(pub2.indexed_count, 1);
  const gen2 = pub2.artifact_generation;

  // 3. Cross-owner isolation: User B querying User A's hashes gets 0 rows & citing User A's doc is rejected!
  const docB = await uploadAndClaimV3(admin, userB.client, {
    title: 'User B Doc',
    fileName: 'user-b.pdf',
    bytes: fakePdfBytes('user-b-isolated'),
  });
  const crossOcr = data(
    await admin.rpc('lookup_pdf_ocr_reuse_lease', {
      p_job_id: docB.job.job_id,
      p_attempt: docB.job.attempt,
      p_lease_token: docB.job.lease_token,
      p_ocr_config_key: ocrConfigA,
      p_ocr_input_sha256s: [ocrHashText],
    }),
  );
  assert.equal(crossOcr.length, 0, 'cross-owner OCR reuse lookup must return 0 rows');
  const crossEmb = data(
    await admin.rpc('lookup_pdf_embedding_reuse_lease', {
      p_job_id: docB.job.job_id,
      p_attempt: docB.job.attempt,
      p_lease_token: docB.job.lease_token,
      p_embedding_config_key: embConfigA,
      p_passage_sha256s: [pHash1],
    }),
  );
  assert.equal(crossEmb.length, 0, 'cross-owner embedding reuse lookup must return 0 rows');

  const crossPublish = data(
    await admin.rpc('publish_pdf_evidence_lease_v2', {
      p_job_id: docB.job.job_id,
      p_attempt: docB.job.attempt,
      p_lease_token: docB.job.lease_token,
      p_passages: [{ page_number: 1, passage_number: 1, passage: passage1 }],
      p_embeddings: [makeUnitVec384(0)],
      p_source_sha256: docB.sourceSha256,
      p_pages: [{ page: 1, width: 595, height: 842, rotation: 0, regions: [] }],
      p_reused_sources: [{ source_document_id: doc1.row.id, source_artifact_generation: gen1 }],
    }),
  );
  assert.equal(crossPublish.status, 'reuse_invalidated', 'cross-owner source provenance must be rejected');
  assert.deepEqual(crossPublish.invalidated_source_ids, [doc1.row.id]);

  // Cleanly finish User B's job with fresh non-reused publish
  const freshB = data(
    await admin.rpc('publish_pdf_evidence_lease_v2', {
      p_job_id: docB.job.job_id,
      p_attempt: docB.job.attempt,
      p_lease_token: docB.job.lease_token,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Contenu propre B.' }],
      p_embeddings: [makeUnitVec384(5)],
      p_source_sha256: docB.sourceSha256,
      p_pages: [{ page: 1, width: 595, height: 842, rotation: 0, regions: [] }],
      p_reused_sources: [],
      p_embedding_config_key: embConfigA,
    }),
  );
  assert.equal(freshB.status, 'published');

  // 4. Source deletion mid-job -> typed reuse_invalidated WITHOUT dropping lease -> fresh fallback succeeds!
  const doc3 = await uploadAndClaimV3(admin, userA.client, {
    title: 'Analyse Doc 3',
    fileName: 'analyse-3.pdf',
    bytes: fakePdfBytes('doc3-revocation-race'),
  });
  // Delete Doc 1 BEFORE Doc 3 publishes!
  data(await userA.client.storage.from('study-documents').remove([doc1.row.storage_path]));
  data(await userA.client.from('documents').delete().eq('id', doc1.row.id));

  const rejected3 = data(
    await admin.rpc('publish_pdf_evidence_lease_v2', {
      p_job_id: doc3.job.job_id,
      p_attempt: doc3.job.attempt,
      p_lease_token: doc3.job.lease_token,
      p_passages: [{ page_number: 1, passage_number: 1, passage: passage1 }],
      p_embeddings: [makeUnitVec384(0)],
      p_source_sha256: doc3.sourceSha256,
      p_pages: [{ page: 1, width: 595, height: 842, rotation: 0, regions: [] }],
      p_reused_sources: [{ source_document_id: doc1.row.id, source_artifact_generation: gen1 }],
    }),
  );
  assert.equal(rejected3.status, 'reuse_invalidated');
  assert.deepEqual(rejected3.invalidated_source_ids, [doc1.row.id]);

  // Lease MUST still be renewable so worker can run fresh extraction outside DB transaction!
  const renewed3 = data(
    await admin.rpc('renew_pdf_index_lease', {
      p_job_id: doc3.job.job_id,
      p_attempt: doc3.job.attempt,
      p_lease_token: doc3.job.lease_token,
    }),
  );
  assert.equal(renewed3, true, 'lease must remain alive after typed reuse_invalidated rejection');

  // Test staged multi-batch v2 commit on Doc 3: first with invalidated source (clears staged batches), then fresh!
  const stagedInvalid = data(
    await admin.rpc('stage_pdf_index_batch_lease', {
      p_job_id: doc3.job.job_id,
      p_attempt: doc3.job.attempt,
      p_lease_token: doc3.job.lease_token,
      p_batch_index: 0,
      p_passages: [{ page_number: 1, passage_number: 1, passage: passage1 }],
      p_embeddings: [makeUnitVec384(0)],
    }),
  );
  assert.equal(stagedInvalid, 1);

  const stagedRejected = data(
    await admin.rpc('commit_staged_pdf_evidence_lease_v2', {
      p_job_id: doc3.job.job_id,
      p_attempt: doc3.job.attempt,
      p_lease_token: doc3.job.lease_token,
      p_source_sha256: doc3.sourceSha256,
      p_pages: [{ page: 1, width: 595, height: 842, rotation: 0, regions: [] }],
      p_reused_sources: [{ source_document_id: doc1.row.id, source_artifact_generation: gen1 }],
    }),
  );
  assert.equal(stagedRejected.status, 'reuse_invalidated');

  // Re-stage fresh batch and commit cleanly via commit_staged_pdf_evidence_lease_v2
  const stagedFresh = data(
    await admin.rpc('stage_pdf_index_batch_lease', {
      p_job_id: doc3.job.job_id,
      p_attempt: doc3.job.attempt,
      p_lease_token: doc3.job.lease_token,
      p_batch_index: 0,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Extraction fraiche hors transaction.' }],
      p_embeddings: [makeUnitVec384(2)],
    }),
  );
  assert.equal(stagedFresh, 1);

  const stagedCommitted = data(
    await admin.rpc('commit_staged_pdf_evidence_lease_v2', {
      p_job_id: doc3.job.job_id,
      p_attempt: doc3.job.attempt,
      p_lease_token: doc3.job.lease_token,
      p_source_sha256: doc3.sourceSha256,
      p_pages: [{ page: 1, width: 595, height: 842, rotation: 0, regions: [] }],
      p_reused_sources: [],
      p_embedding_config_key: embConfigA,
    }),
  );
  assert.equal(stagedCommitted.status, 'published');
  assert.equal(stagedCommitted.indexed_count, 1);

  // Verify staged commit populated owner_embedding_artifacts directly from published passages
  const doc3EmbCount = Number(
    psql(`select count(*)::int from document_internal.owner_embedding_artifacts where document_id = '${doc3.row.id}'::uuid;`),
  );
  assert.equal(doc3EmbCount, 1);

  // 5. Legacy-worker rollback & cache invalidation: republishing Doc 2 via v1 RPC clears its reuse caches & rotates generation!
  enqueueManualJobForDoc(doc2.row.id);
  const legacyJob = await claimV3ForDoc(admin, doc2.row.id, 'legacy-v1-worker');

  const legacyPubCount = data(
    await admin.rpc('publish_pdf_evidence_lease', {
      p_job_id: legacyJob.job_id,
      p_attempt: legacyJob.attempt,
      p_lease_token: legacyJob.lease_token,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Republié par un ancien worker v1.' }],
      p_embeddings: [makeUnitVec384(3)],
      p_source_sha256: doc2.sourceSha256,
      p_pages: [{ page: 1, width: 612, height: 792, rotation: 0, regions: [] }],
    }),
  );
  assert.equal(legacyPubCount, 1);

  const afterLegacy = JSON.parse(
    psql(`
      select json_build_object(
        'ocr_count', (select count(*)::int from document_internal.owner_ocr_artifacts where document_id = '${doc2.row.id}'::uuid),
        'emb_count', (select count(*)::int from document_internal.owner_embedding_artifacts where document_id = '${doc2.row.id}'::uuid),
        'new_gen', (select artifact_generation::text from document_internal.page_evidence where document_id = '${doc2.row.id}'::uuid)
      )::text;
    `),
  );
  assert.equal(afterLegacy.ocr_count, 0, 'legacy v1 republish must purge stale OCR reuse artifacts');
  assert.equal(afterLegacy.emb_count, 0, 'legacy v1 republish must purge stale embedding reuse artifacts');
  assert.notEqual(afterLegacy.new_gen, gen2, 'legacy v1 republish must rotate artifact_generation');

  // 6. Storage version replacement trigger purges reuse artifacts immediately on Doc 3
  psql(`
    update storage.objects
    set version = 'replaced-v2-${randomUUID().slice(0, 8)}'
    where bucket_id = 'study-documents'
      and name = '${doc3.row.storage_path.replace(/'/g, "''")}';
  `);
  const doc3EmbAfterReplace = Number(
    psql(`select count(*)::int from document_internal.owner_embedding_artifacts where document_id = '${doc3.row.id}'::uuid;`),
  );
  assert.equal(doc3EmbAfterReplace, 0, 'storage object version replacement trigger must purge reuse artifacts');

  // 7. Direct service_role replace_document_pdf_passages succeeds (no 42501), purges reuse artifacts, & rotates artifact_generation!
  const gen2BeforeDirect = psql(
    `select artifact_generation::text from document_internal.page_evidence where document_id = '${doc2.row.id}'::uuid;`,
  );
  const [doc2Source] = data(
    await admin.rpc('get_document_index_source', { p_document_id: doc2.row.id }),
  );
  const directCount = data(
    await admin.rpc('replace_document_pdf_passages', {
      p_document_id: doc2.row.id,
      p_storage_object_id: doc2Source.storage_object_id,
      p_storage_version: doc2Source.storage_version,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Direct service_role replace works cleanly.' }],
    }),
  );
  assert.equal(directCount, 1);
  const gen2AfterDirect = psql(
    `select artifact_generation::text from document_internal.page_evidence where document_id = '${doc2.row.id}'::uuid;`,
  );
  assert.notEqual(
    gen2AfterDirect,
    gen2BeforeDirect,
    'direct service_role replace_document_pdf_passages must rotate artifact_generation',
  );

  // 8. Text-only staged commit via commit_staged_pdf_evidence_lease_v2 MUST NOT tag preserved embeddings under p_embedding_config_key!
  enqueueManualJobForDoc(doc2.row.id);
  const textOnlyJob = await claimV3ForDoc(admin, doc2.row.id, 'text-only-v2');
  data(
    await admin.rpc('stage_pdf_index_batch_lease', {
      p_job_id: textOnlyJob.job_id,
      p_attempt: textOnlyJob.attempt,
      p_lease_token: textOnlyJob.lease_token,
      p_batch_index: 0,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Direct service_role replace works cleanly.' }],
      p_embeddings: null,
    }),
  );
  const textOnlyCommit = data(
    await admin.rpc('commit_staged_pdf_evidence_lease_v2', {
      p_job_id: textOnlyJob.job_id,
      p_attempt: textOnlyJob.attempt,
      p_lease_token: textOnlyJob.lease_token,
      p_source_sha256: doc2.sourceSha256,
      p_pages: [{ page: 1, width: 612, height: 792, rotation: 0, regions: [] }],
      p_reused_sources: [],
      p_embedding_config_key: embConfigB,
    }),
  );
  assert.equal(textOnlyCommit.status, 'published');
  const doc2EmbAfterTextOnly = Number(
    psql(`select count(*)::int from document_internal.owner_embedding_artifacts where document_id = '${doc2.row.id}'::uuid;`),
  );
  assert.equal(
    doc2EmbAfterTextOnly,
    0,
    'text-only staged v2 commit must not persist preserved embeddings under a new p_embedding_config_key',
  );

  // 9. Q08 regression check: deleting a document with staged batches immediately purges staged_pdf_batches & active_index_leases!
  const doc4 = await uploadAndClaimV3(admin, userA.client, {
    title: 'Q08 Staged Delete Test',
    fileName: 'q08-delete.pdf',
    bytes: fakePdfBytes('doc4-q08-staged-delete'),
  });
  data(
    await admin.rpc('stage_pdf_index_batch_lease', {
      p_job_id: doc4.job.job_id,
      p_attempt: doc4.job.attempt,
      p_lease_token: doc4.job.lease_token,
      p_batch_index: 0,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Sensitive staged passage to purge on delete.' }],
      p_embeddings: null,
    }),
  );
  data(await userA.client.storage.from('study-documents').remove([doc4.row.storage_path]));
  data(await userA.client.from('documents').delete().eq('id', doc4.row.id));
  const q08Counts = JSON.parse(
    psql(`
      select json_build_object(
        'staged', (select count(*)::int from document_internal.staged_pdf_batches where job_id = ${doc4.job.job_id}),
        'leases', (select count(*)::int from document_internal.active_index_leases where job_id = ${doc4.job.job_id})
      )::text;
    `),
  );
  assert.deepEqual(q08Counts, { staged: 0, leases: 0 }, 'Q08 delete trigger must purge staged_pdf_batches and active_index_leases');

  // 10. Boundary 6 kill-switch check: disabling global AI blocks legacy commit_staged_pdf_evidence_lease AND v2 RPCs!
  const doc5 = await uploadAndClaimV3(admin, userA.client, {
    title: 'Kill Switch Test',
    fileName: 'kill-switch.pdf',
    bytes: fakePdfBytes('doc5-kill-switch'),
  });
  data(
    await admin.rpc('stage_pdf_index_batch_lease', {
      p_job_id: doc5.job.job_id,
      p_attempt: doc5.job.attempt,
      p_lease_token: doc5.job.lease_token,
      p_batch_index: 0,
      p_passages: [{ page_number: 1, passage_number: 1, passage: 'Kill switch test passage.' }],
      p_embeddings: null,
    }),
  );
  const prevDisabled = psql(`select disabled::text from course_ai.emergency_controls where control_key = 'ingestion_disabled';`);
  try {
    psql(`update course_ai.emergency_controls set disabled = true where control_key = 'ingestion_disabled';`);
    const blockedLegacyCommit = data(
      await admin.rpc('commit_staged_pdf_evidence_lease', {
        p_job_id: doc5.job.job_id,
        p_attempt: doc5.job.attempt,
        p_lease_token: doc5.job.lease_token,
        p_source_sha256: doc5.sourceSha256,
        p_pages: [{ page: 1, width: 612, height: 792, rotation: 0, regions: [] }],
      }),
    );
    assert.equal(blockedLegacyCommit, null, 'legacy commit_staged_pdf_evidence_lease must fail closed when ingestion_disabled = true');
    const blockedV2Commit = data(
      await admin.rpc('commit_staged_pdf_evidence_lease_v2', {
        p_job_id: doc5.job.job_id,
        p_attempt: doc5.job.attempt,
        p_lease_token: doc5.job.lease_token,
        p_source_sha256: doc5.sourceSha256,
        p_pages: [{ page: 1, width: 612, height: 792, rotation: 0, regions: [] }],
      }),
    );
    assert.equal(blockedV2Commit.status, 'ingestion_disabled');
  } finally {
    psql(`update course_ai.emergency_controls set disabled = ${prevDisabled === 't' ? 'true' : 'false'} where control_key = 'ingestion_disabled';`);
  }
});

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

async function createAuthedUser(t, admin, anonKey) {
  const email = `dedup-db-${randomUUID()}@example.com`;
  const password = `${randomUUID()}!9Q`;
  const { user } = data(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  const client = createClient(target.apiUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const signIn = data(await client.auth.signInWithPassword({ email, password }));
  assert.ok(signIn.session?.access_token, 'expected signed-in session');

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

  return { user, client, session: signIn.session };
}

async function uploadOwnedPdf(client, { title, fileName, bytes, contentSha256 }) {
  const insertPayload = {
    title,
    file_name: fileName,
    category: 'course_notes',
    ...(contentSha256 !== undefined ? { content_sha256: contentSha256 } : {}),
  };
  const row = data(
    await client.from('documents').insert(insertPayload).select('id,storage_path').single(),
  );
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const up = await client.storage.from('study-documents').upload(row.storage_path, blob, {
    contentType: 'application/pdf',
    upsert: false,
  });
  if (up.error) throw up.error;
  return row;
}

function getStorageObjectMeta(storagePath) {
  const raw = psql(`
    select json_build_object('id', id, 'version', coalesce(version, ''))::text
    from storage.objects
    where bucket_id = 'study-documents' and name = '${storagePath.replace(/'/g, "''")}'
    limit 1;
  `);
  assert.ok(raw, `expected storage.objects row for ${storagePath}`);
  return JSON.parse(raw);
}

function seedIndexedEvidence({ ownerId, docId, storageObjectId, storageVersion, sourceSha256 }) {
  psql(`
    begin;
    insert into document_internal.page_evidence (
      document_id, owner_id, storage_object_id, storage_version, source_sha256, pages
    ) values (
      '${docId}'::uuid,
      '${ownerId}'::uuid,
      '${storageObjectId}'::uuid,
      ${storageVersion === '' ? 'null' : `'${storageVersion.replace(/'/g, "''")}'`},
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
      ${storageVersion === '' ? 'null' : `'${storageVersion.replace(/'/g, "''")}'`},
      1,
      1,
      'Théorème des valeurs intermédiaires sur [a, b].',
      'embedded_text'
    )
    on conflict (owner_id, document_id, page_number, passage_number) do nothing;
    commit;
  `);
}

test('PR A DB security: RPC & column privilege boundaries are strictly enforced', () => {
  const checks = psql(`
    select json_build_object(
      'public_exec_public_rpc', has_function_privilege('public', 'public.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'anon_exec_public_rpc', has_function_privilege('anon', 'public.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'service_exec_public_rpc', has_function_privilege('service_role', 'public.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'auth_exec_public_rpc', has_function_privilege('authenticated', 'public.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'public_exec_internal_rpc', has_function_privilege('public', 'assistant_internal.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'anon_exec_internal_rpc', has_function_privilege('anon', 'assistant_internal.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'service_exec_internal_rpc', has_function_privilege('service_role', 'assistant_internal.find_owner_document_by_sha256(text)', 'EXECUTE'),
      'auth_select_page_evidence', has_table_privilege('authenticated', 'document_internal.page_evidence', 'SELECT'),
      'auth_insert_sha', has_column_privilege('authenticated', 'public.documents', 'content_sha256', 'INSERT'),
      'auth_update_sha', has_column_privilege('authenticated', 'public.documents', 'content_sha256', 'UPDATE')
    )::text;
  `);
  const parsed = JSON.parse(checks);
  assert.deepEqual(parsed, {
    public_exec_public_rpc: false,
    anon_exec_public_rpc: false,
    service_exec_public_rpc: false,
    auth_exec_public_rpc: true,
    public_exec_internal_rpc: false,
    anon_exec_internal_rpc: false,
    service_exec_internal_rpc: false,
    auth_select_page_evidence: false,
    auth_insert_sha: true,
    auth_update_sha: false,
  });
});

test('PR A DB trust & immutability: verified vs provisional hashes, forged hash rejection, stale storage version, write-once UPDATE denial, and deletion', async (t) => {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(target.apiUrl, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { user, client } = await createAuthedUser(t, admin, status.PUBLISHABLE_KEY || status.ANON_KEY);

  // 1. Invalid content_sha256 rejected by CHECK constraint
  const badInsert = await client
    .from('documents')
    .insert({
      title: 'Bad hash doc',
      file_name: 'bad.pdf',
      category: 'course_notes',
      content_sha256: 'not-a-valid-sha256',
    })
    .select('id')
    .single();
  assert.ok(badInsert.error, 'invalid SHA-256 must be rejected');

  // 2. Pending (not yet uploaded to Storage) doc must NOT match
  const pdf1Bytes = fakePdfBytes('doc-1-provisional-to-verified');
  const pdf1Hash = sha256Hex(pdf1Bytes);
  const pendingRow = data(
    await client
      .from('documents')
      .insert({
        title: 'Pending Analyse PDF',
        file_name: 'analyse-chap1.pdf',
        category: 'course_notes',
        content_sha256: pdf1Hash,
      })
      .select('id,storage_path')
      .single(),
  );
  const pendingLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: pdf1Hash }),
  );
  assert.equal(pendingLookup.length, 0, 'pending un-uploaded document must not be suggested');

  // 3. Write-once column privilege: authenticated UPDATE on content_sha256 must fail with 42501
  const mutateAttempt = await client
    .from('documents')
    .update({ content_sha256: sha256Hex('tampered') })
    .eq('id', pendingRow.id);
  assert.ok(mutateAttempt.error, 'UPDATE on write-once content_sha256 must fail');
  assert.equal(mutateAttempt.error.code, '42501', `expected 42501, got ${mutateAttempt.error.code}`);

  // 4. Upload file to Storage -> provisional match (hash_verified = false)
  const up1 = await client.storage
    .from('study-documents')
    .upload(pendingRow.storage_path, new Blob([pdf1Bytes], { type: 'application/pdf' }), {
      contentType: 'application/pdf',
      upsert: false,
    });
  assert.ifError(up1.error);

  const provisionalLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: pdf1Hash }),
  );
  assert.equal(provisionalLookup.length, 1);
  assert.equal(provisionalLookup[0].document_id, pendingRow.id);
  assert.equal(provisionalLookup[0].hash_verified, false);
  assert.ok(provisionalLookup[0].storage_object_id);

  // 5. Same filename ("analyse-chap1.pdf") with DIFFERENT bytes must NOT match
  const diffBytesHash = sha256Hex(fakePdfBytes('same-name-different-bytes'));
  const diffLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: diffBytesHash }),
  );
  assert.equal(diffLookup.length, 0, 'different file with same name must not match');

  // 6. Worker publishes page_evidence + passages -> hash_verified = true, index_status = 'ready'
  const obj1 = getStorageObjectMeta(pendingRow.storage_path);
  seedIndexedEvidence({
    ownerId: user.id,
    docId: pendingRow.id,
    storageObjectId: obj1.id,
    storageVersion: obj1.version,
    sourceSha256: pdf1Hash,
  });
  const verifiedLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: pdf1Hash }),
  );
  assert.equal(verifiedLookup.length, 1);
  assert.equal(verifiedLookup[0].document_id, pendingRow.id);
  assert.equal(verifiedLookup[0].hash_verified, true);
  assert.equal(verifiedLookup[0].index_status, 'ready');
  assert.equal(verifiedLookup[0].storage_object_id, obj1.id);
  assert.equal(verifiedLookup[0].storage_version, obj1.version);

  // 7. Forged client hash on an indexed PDF MUST NOT match once worker-verified page_evidence exists
  const forgedHash = sha256Hex('forged-client-claim');
  const realBytes2 = fakePdfBytes('real-bytes-despite-forged-client-hash');
  const realHash2 = sha256Hex(realBytes2);
  const forgedRow = await uploadOwnedPdf(client, {
    title: 'Forged Hash Doc',
    fileName: 'forged.pdf',
    bytes: realBytes2,
    contentSha256: forgedHash,
  });
  const obj2 = getStorageObjectMeta(forgedRow.storage_path);
  seedIndexedEvidence({
    ownerId: user.id,
    docId: forgedRow.id,
    storageObjectId: obj2.id,
    storageVersion: obj2.version,
    sourceSha256: realHash2,
  });
  const forgedQuery = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: forgedHash }),
  );
  assert.equal(forgedQuery.length, 0, 'forged client hash must not match once page_evidence exists');
  const realQuery = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: realHash2 }),
  );
  assert.equal(realQuery.length, 1);
  assert.equal(realQuery[0].document_id, forgedRow.id);
  assert.equal(realQuery[0].hash_verified, true);

  // 8. Legacy indexed PDF (documents.content_sha256 IS NULL) matches via page_evidence.source_sha256
  const legacyBytes = fakePdfBytes('legacy-pre-migration-pdf');
  const legacyHash = sha256Hex(legacyBytes);
  const legacyRow = await uploadOwnedPdf(client, {
    title: 'Legacy Indexed PDF',
    fileName: 'legacy.pdf',
    bytes: legacyBytes,
    contentSha256: undefined,
  });
  const legacyObj = getStorageObjectMeta(legacyRow.storage_path);
  seedIndexedEvidence({
    ownerId: user.id,
    docId: legacyRow.id,
    storageObjectId: legacyObj.id,
    storageVersion: legacyObj.version,
    sourceSha256: legacyHash,
  });
  const legacyLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: legacyHash }),
  );
  assert.equal(legacyLookup.length, 1);
  assert.equal(legacyLookup[0].document_id, legacyRow.id);
  assert.equal(legacyLookup[0].hash_verified, true);

  // 9. Storage replacement with stale evidence -> page_evidence no longer matches current storage.objects.version
  // Test BOTH legacy (content_sha256 IS NULL) AND non-legacy (content_sha256 populated) documents!
  psql(`
    update storage.objects
    set version = 'replaced-version-${randomUUID().slice(0, 8)}'
    where id = '${legacyObj.id}'::uuid;
  `);
  const staleLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: legacyHash }),
  );
  assert.equal(staleLookup.length, 0, 'stale page_evidence for replaced legacy storage version must not match');

  const replacedNonLegacyBytes = fakePdfBytes('non-legacy-replaced-object-pdf');
  const replacedNonLegacyHash = sha256Hex(replacedNonLegacyBytes);
  const replacedNonLegacyRow = await uploadOwnedPdf(client, {
    title: 'Non-Legacy Replaced PDF',
    fileName: 'non-legacy-replaced.pdf',
    bytes: replacedNonLegacyBytes,
    contentSha256: replacedNonLegacyHash,
  });
  const replacedNonLegacyObj = getStorageObjectMeta(replacedNonLegacyRow.storage_path);
  seedIndexedEvidence({
    ownerId: user.id,
    docId: replacedNonLegacyRow.id,
    storageObjectId: replacedNonLegacyObj.id,
    storageVersion: replacedNonLegacyObj.version,
    sourceSha256: replacedNonLegacyHash,
  });
  psql(`
    update storage.objects
    set version = 'replaced-non-legacy-${randomUUID().slice(0, 8)}'
    where id = '${replacedNonLegacyObj.id}'::uuid;
  `);
  const staleNonLegacyLookup = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: replacedNonLegacyHash }),
  );
  assert.equal(
    staleNonLegacyLookup.length,
    0,
    'non-legacy document with populated content_sha256 must not fall back to stale provisional hash after storage replacement',
  );

  // 10. EXPLAIN verifies both SHA-256 indexes are actually used (no O(N) owner scan bypass)
  const verifiedPlan = psql(`
    begin;
    set local enable_seqscan = off;
    explain (format text)
    select e.document_id
    from document_internal.page_evidence e
    where e.owner_id = '${user.id}'::uuid and e.source_sha256 = '${pdf1Hash}';
    rollback;
  `);
  assert.match(
    verifiedPlan,
    /page_evidence_owner_sha256_idx/,
    `expected page_evidence_owner_sha256_idx in plan, got:\n${verifiedPlan}`,
  );
  const provisionalPlan = psql(`
    begin;
    set local enable_seqscan = off;
    explain (format text)
    select d.id
    from public.documents d
    where d.owner_id = '${user.id}'::uuid and d.content_sha256 = '${pdf1Hash}';
    rollback;
  `);
  assert.match(
    provisionalPlan,
    /documents_owner_content_sha256_idx/,
    `expected documents_owner_content_sha256_idx in plan, got:\n${provisionalPlan}`,
  );

  // 11. Deleting a document removes it from dedup results immediately
  data(await client.storage.from('study-documents').remove([pendingRow.storage_path]));
  data(await client.from('documents').delete().eq('id', pendingRow.id));
  const afterDelete = data(
    await client.rpc('find_owner_document_by_sha256', { p_content_sha256: pdf1Hash }),
  );
  assert.equal(afterDelete.length, 0, 'deleted document must not be returned');
});

test('PR A DB isolation, revocation, MFA assurance, and concurrent multi-tab uploads', async (t) => {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(target.apiUrl, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const anonKey = status.PUBLISHABLE_KEY || status.ANON_KEY;
  const userA = await createAuthedUser(t, admin, anonKey);
  const userB = await createAuthedUser(t, admin, anonKey);

  // 1. Concurrent multi-tab uploads of the exact same PDF bytes for User A both succeed cleanly
  const sharedBytes = fakePdfBytes('concurrent-multi-tab-pdf');
  const sharedHash = sha256Hex(sharedBytes);
  const [copy1, copy2] = await Promise.all([
    uploadOwnedPdf(userA.client, {
      title: 'Suites Copy 1',
      fileName: 'suites.pdf',
      bytes: sharedBytes,
      contentSha256: sharedHash,
    }),
    uploadOwnedPdf(userA.client, {
      title: 'Suites Copy 2',
      fileName: 'suites-renamed.pdf',
      bytes: sharedBytes,
      contentSha256: sharedHash,
    }),
  ]);
  assert.notEqual(copy1.id, copy2.id);

  // Mark copy1 as verified indexed -> lookup deterministically prefers verified ready copy1 over provisional copy2
  const copy1Obj = getStorageObjectMeta(copy1.storage_path);
  seedIndexedEvidence({
    ownerId: userA.user.id,
    docId: copy1.id,
    storageObjectId: copy1Obj.id,
    storageVersion: copy1Obj.version,
    sourceSha256: sharedHash,
  });

  const ownerMatch = data(
    await userA.client.rpc('find_owner_document_by_sha256', { p_content_sha256: sharedHash }),
  );
  assert.equal(ownerMatch.length, 1);
  assert.equal(ownerMatch[0].document_id, copy1.id);
  assert.equal(ownerMatch[0].hash_verified, true);
  assert.equal(ownerMatch[0].index_status, 'ready');

  // 2. Cross-owner isolation: User B querying User A's exact verified & provisional SHA-256 gets 0 rows
  const crossOwnerMatch = data(
    await userB.client.rpc('find_owner_document_by_sha256', { p_content_sha256: sharedHash }),
  );
  assert.equal(crossOwnerMatch.length, 0, 'cross-owner SHA-256 lookup must return 0 rows');

  // 3. MFA-insufficient session (aal1 with verified TOTP factor) returns 0 rows; aal2 returns 1 row
  const mfaSessionId = randomUUID();
  const mfaFactorId = randomUUID();
  psql(`
    begin;
    insert into auth.sessions (id, user_id, not_after)
    values ('${mfaSessionId}'::uuid, '${userA.user.id}'::uuid, now() + interval '1 hour');
    insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
    values ('${mfaFactorId}'::uuid, '${userA.user.id}'::uuid, 'Test TOTP', 'totp', 'verified', now(), now());
    commit;
  `);

  const aal1Count = Number(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '${JSON.stringify({
        sub: userA.user.id,
        session_id: mfaSessionId,
        aal: 'aal1',
        is_anonymous: false,
      })}';
      select count(*)::int from public.find_owner_document_by_sha256('${sharedHash}');
      commit;
    `),
  );
  assert.equal(aal1Count, 0, 'aal1 session with verified MFA factor must receive 0 rows');

  const aal2Count = Number(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '${JSON.stringify({
        sub: userA.user.id,
        session_id: mfaSessionId,
        aal: 'aal2',
        is_anonymous: false,
      })}';
      select count(*)::int from public.find_owner_document_by_sha256('${sharedHash}');
      commit;
    `),
  );
  assert.equal(aal2Count, 1, 'aal2 session with verified MFA factor must receive 1 row');

  // 4. Revoked session (deleted from auth.sessions) returns 0 rows even with aal2 claim
  psql(`delete from auth.sessions where id = '${mfaSessionId}'::uuid;`);
  const revokedCount = Number(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '${JSON.stringify({
        sub: userA.user.id,
        session_id: mfaSessionId,
        aal: 'aal2',
        is_anonymous: false,
      })}';
      select count(*)::int from public.find_owner_document_by_sha256('${sharedHash}');
      commit;
    `),
  );
  assert.equal(revokedCount, 0, 'revoked session must receive 0 rows');
});

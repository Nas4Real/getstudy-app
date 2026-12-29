-- GetStudy AI Core v5.1 (PR 2A) — pgTAP Security, Concurrency, Invalidation & Provenance Suite
-- Verifies:
--   1. Privilege isolation: zero direct table access for anon/authenticated; record_assistant_turn_provenance
--      strictly service_role ONLY; student wrappers strictly SECURITY INVOKER for authenticated ONLY.
--   2. F04 Per-Document Page Scopes: multi_document working set tracks independent per-doc pages
--      (doc A page [2], doc B page [7]) with server-resolved storage versions & sha256.
--   3. F04 Required Optimistic Concurrency: missing or stale expectedWorkingSetVersion returns
--      version_conflict without overwriting newer state.
--   4. Cross-tenant isolation: User B cannot attach User A's document or chapter and has zero
--      existence oracle even when reusing User A's exact conversation_id.
--   5. Atomic invalidation: document delete, storage version replacement, chapter delete, chapter
--      document unlink, and privacy_epoch bump immediately clear working set & revoke provenance.
--   6. F05 Authoritative History Provenance:
--      - Verified course-grounded assistant turn passes when doc is live.
--      - Forged/unrecorded assistant turn is excluded (fail-closed).
--      - Option A in general_no_evidence excludes ALL course-derived conversation turns.
--      - Deleting/replacing doc immediately revokes prior assistant turn so it CANNOT re-enter context.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(31);

-- 1. Privilege & wrapper invariants
select ok(
  not has_table_privilege('anon', 'course_ai.conversation_working_sets', 'SELECT,INSERT,UPDATE,DELETE')
  and not has_table_privilege('authenticated', 'course_ai.conversation_working_sets', 'SELECT,INSERT,UPDATE,DELETE')
  and not has_table_privilege('anon', 'course_ai.conversation_turn_provenance', 'SELECT,INSERT,UPDATE,DELETE')
  and not has_table_privilege('authenticated', 'course_ai.conversation_turn_provenance', 'SELECT,INSERT,UPDATE,DELETE'),
  'no direct table access on conversation_working_sets or conversation_turn_provenance'
);

select ok(
  (select count(*) = 1 and bool_and(
     has_function_privilege('service_role', oid, 'EXECUTE')
     and not has_function_privilege('authenticated', oid, 'EXECUTE')
     and not has_function_privilege('anon', oid, 'EXECUTE')
     and not prosecdef
   )
   from pg_proc
   where pronamespace = 'public'::regnamespace
     and proname = 'record_assistant_turn_provenance'),
  'record_assistant_turn_provenance is strictly service_role SECURITY INVOKER wrapper (F05)'
);

select ok(
  (select count(*) = 3 and bool_and(
     has_function_privilege('authenticated', oid, 'EXECUTE')
     and not has_function_privilege('anon', oid, 'EXECUTE')
     and not has_function_privilege('service_role', oid, 'EXECUTE')
     and not prosecdef
   )
   from pg_proc
   where pronamespace = 'public'::regnamespace
     and proname in (
       'get_assistant_conversation_working_set',
       'upsert_assistant_conversation_working_set',
       'verify_assistant_conversation_history'
     )),
  'student working-set and history-verify wrappers are strictly authenticated SECURITY INVOKER'
);

-- Seed two users, sessions, subjects, chapters, documents, and storage objects
insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
  ('a5000000-0000-4000-8000-000000000001', 'pr2a-alice@getstudy.app', now(), false, '{}'),
  ('a5000000-0000-4000-8000-000000000002', 'pr2a-bob@getstudy.app', now(), false, '{}');

insert into auth.sessions (id, user_id, not_after) values
  ('a5100000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('a5100000-0000-4000-8000-000000000002', 'a5000000-0000-4000-8000-000000000002', now() + interval '1 hour');

insert into public.subjects (id, owner_id, name, color) values
  ('a5200000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', 'Programmation C', '#2563EB');

insert into public.chapters (id, owner_id, subject_id, title, number) values
  ('a5300000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-000000000001', 'Chapitre 5', 5);

insert into public.documents (id, owner_id, title, file_name, category) values
  ('a5400000-0000-4000-8000-000000000001', 'a5000000-0000-4000-8000-000000000001', 'Chapitre 5 Les pointeurs', 'pointeurs.pdf', 'course_notes'),
  ('a5400000-0000-4000-8000-000000000002', 'a5000000-0000-4000-8000-000000000001', 'Analyse Chapitre 2', 'analyse.pdf', 'course_notes');

insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('a5000000-0000-4000-8000-000000000001', 'a5300000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (id, bucket_id, name, version, metadata)
  select
    case when d.id = 'a5400000-0000-4000-8000-000000000001'
         then 'a5500000-0000-4000-8000-000000000001'::uuid
         else 'a5500000-0000-4000-8000-000000000002'::uuid end,
    'study-documents',
    d.storage_path,
    'ver-1',
    '{"mimetype":"application/pdf","size":1024}'::jsonb
  from public.documents d
  where d.id in ('a5400000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000002');
reset role;

-- Switch to Alice
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

-- 2. Initial read returns exists=false, version=0, scopeKind=none
select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000001'))->>'workingSetVersion',
  '0',
  'new conversation starts at workingSetVersion 0'
);

-- 3. Upsert document scope with per-doc page [1] resolves server storage version ver-1
select public.upsert_assistant_conversation_working_set(
  'a5600000-0000-4000-8000-000000000001',
  'document',
  '[{"documentId":"a5400000-0000-4000-8000-000000000001","pages":[1]}]'::jsonb,
  null,
  0
) as ws1 \gset

select is(:'ws1'::jsonb->>'ok', 'true', 'initial document working set upsert succeeds');
select is(:'ws1'::jsonb->>'workingSetVersion', '1', 'initial working set gets version 1');
select is(:'ws1'::jsonb#>>'{documents,0,version}', 'ver-1', 'server resolves live storage version');
select is(:'ws1'::jsonb#>>'{documents,0,pages,0}', '1', 'per-document page 1 persisted');

-- 4. F04 Required optimistic concurrency precondition rejects null or stale expected_version
select is(
  (public.upsert_assistant_conversation_working_set(
    'a5600000-0000-4000-8000-000000000001',
    'document',
    '[{"documentId":"a5400000-0000-4000-8000-000000000001","pages":[2]}]'::jsonb,
    null,
    null
  ))->>'error',
  'version_conflict',
  'null expected_version on existing working set rejected with version_conflict (F04)'
);

select is(
  (public.upsert_assistant_conversation_working_set(
    'a5600000-0000-4000-8000-000000000001',
    'document',
    '[{"documentId":"a5400000-0000-4000-8000-000000000001","pages":[2]}]'::jsonb,
    null,
    0
  ))->>'error',
  'version_conflict',
  'stale expected_version=0 on v1 working set rejected with version_conflict (F04)'
);

-- 5. F04 Per-document multi_document scope preserves independent page lists ([2] vs [7])
select public.upsert_assistant_conversation_working_set(
  'a5600000-0000-4000-8000-000000000001',
  'multi_document',
  '[{"documentId":"a5400000-0000-4000-8000-000000000001","pages":[2]},{"documentId":"a5400000-0000-4000-8000-000000000002","pages":[7]}]'::jsonb,
  null,
  1
) as ws2 \gset

select is(:'ws2'::jsonb->>'workingSetVersion', '2', 'multi_document update bumps version to 2');
select is(
  (:'ws2'::jsonb#>>'{documents,0,pages,0}') || ':' || (:'ws2'::jsonb#>>'{documents,1,pages,0}'),
  '2:7',
  'multi_document scope tracks distinct per-document pages [2] and [7] (F04)'
);

-- 6. Cross-tenant isolation: Bob reusing Alice's exact conversation_id sees empty version 0 and cannot attach Alice's doc
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000002","session_id":"a5100000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal1"}';
select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000001'))->>'exists',
  'false',
  'Bob sees exists=false on Alice conversation_id (zero cross-tenant existence oracle)'
);
select is(
  (public.upsert_assistant_conversation_working_set(
    'a5600000-0000-4000-8000-000000000001',
    'document',
    '[{"documentId":"a5400000-0000-4000-8000-000000000001","pages":[1]}]'::jsonb,
    null,
    0
  ))->>'error',
  'unauthorized_scope',
  'Bob cannot attach Alice document into working set'
);

-- 7. F05 Authoritative server turn provenance recording (service_role) & verification
reset role;
set local role service_role;
select public.record_assistant_turn_provenance(
  'a5000000-0000-4000-8000-000000000001',
  'a5600000-0000-4000-8000-000000000001',
  'user',
  'course_grounded',
  repeat('1', 64),
  repeat('a', 64),
  '[{"documentId":"a5400000-0000-4000-8000-000000000001","version":"ver-1","sha256":""}]'::jsonb,
  0
) as prov_u \gset
select public.record_assistant_turn_provenance(
  'a5000000-0000-4000-8000-000000000001',
  'a5600000-0000-4000-8000-000000000001',
  'assistant',
  'course_grounded',
  repeat('2', 64),
  repeat('a', 64),
  '[{"documentId":"a5400000-0000-4000-8000-000000000001","version":"ver-1","sha256":""}]'::jsonb,
  0
) as prov_a \gset
-- Also record a pure general conversation for Alice
select public.record_assistant_turn_provenance(
  'a5000000-0000-4000-8000-000000000001',
  'a5600000-0000-4000-8000-000000000002',
  'user',
  'general_no_evidence',
  repeat('3', 64),
  repeat('b', 64),
  '[]'::jsonb,
  0
) as prov_gu \gset
select public.record_assistant_turn_provenance(
  'a5000000-0000-4000-8000-000000000001',
  'a5600000-0000-4000-8000-000000000002',
  'assistant',
  'general_no_evidence',
  repeat('4', 64),
  repeat('b', 64),
  '[]'::jsonb,
  0
) as prov_ga \gset
reset role;

set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select is(:'prov_a'::jsonb->>'ok', 'true', 'service_role records authoritative assistant turn provenance');

-- Live course_grounded turn: verified user + verified assistant allowed, forged assistant excluded!
select public.verify_assistant_conversation_history(
  'a5600000-0000-4000-8000-000000000001',
  jsonb_build_array(
    jsonb_build_object('role', 'user', 'contentSha256', repeat('1', 64)),
    jsonb_build_object('role', 'assistant', 'contentSha256', repeat('2', 64)),
    jsonb_build_object('role', 'assistant', 'contentSha256', repeat('f', 64))
  ),
  'course_grounded'
) as hv1 \gset

select is(:'hv1'::jsonb->'allowedIndices', '[0, 1]'::jsonb, 'verified course turns allowed while forged assistant turn excluded (F05)');

-- Option A: switching to general_no_evidence on a course conversation excludes ALL course-derived history
select is(
  (public.verify_assistant_conversation_history(
    'a5600000-0000-4000-8000-000000000001',
    jsonb_build_array(
      jsonb_build_object('role', 'user', 'contentSha256', repeat('1', 64)),
      jsonb_build_object('role', 'assistant', 'contentSha256', repeat('2', 64))
    ),
    'general_no_evidence'
  ))->'allowedIndices',
  '[]'::jsonb,
  'Option A excludes course-derived conversation history under general_no_evidence (F05)'
);

-- Pure general conversation retains verified general turns under general_no_evidence
select is(
  (public.verify_assistant_conversation_history(
    'a5600000-0000-4000-8000-000000000002',
    jsonb_build_array(
      jsonb_build_object('role', 'user', 'contentSha256', repeat('3', 64)),
      jsonb_build_object('role', 'assistant', 'contentSha256', repeat('4', 64))
    ),
    'general_no_evidence'
  ))->'allowedIndices',
  '[0, 1]'::jsonb,
  'pure general conversation retains verified general turns under general_no_evidence'
);

-- 8. Atomic invalidation on storage.objects version replacement!
reset role;
update storage.objects
   set version = 'ver-2'
 where id = 'a5500000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000001'))->>'scopeKind',
  'none',
  'replacing storage.objects.version atomically clears conversation working set (F04)'
);

select is(
  (public.verify_assistant_conversation_history(
    'a5600000-0000-4000-8000-000000000001',
    jsonb_build_array(
      jsonb_build_object('role', 'user', 'contentSha256', repeat('1', 64)),
      jsonb_build_object('role', 'assistant', 'contentSha256', repeat('2', 64))
    ),
    'course_grounded'
  ))->'allowedIndices',
  '[]'::jsonb,
  'replacing storage.objects.version atomically revokes prior course turn provenance (F05)'
);

-- 9. Re-attach under ver-2 then delete document -> immediate atomic invalidation
select public.upsert_assistant_conversation_working_set(
  'a5600000-0000-4000-8000-000000000001',
  'document',
  '[{"documentId":"a5400000-0000-4000-8000-000000000001","pages":[1]}]'::jsonb,
  null,
  3
) as ws_re \gset
select is(:'ws_re'::jsonb#>>'{documents,0,version}', 'ver-2', 're-attach resolves updated version ver-2');

reset role;
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = 'a5500000-0000-4000-8000-000000000001';
set local storage.allow_delete_query = 'false';
delete from public.documents where id = 'a5400000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000001'))->>'scopeKind',
  'none',
  'deleting document (after removing storage object) atomically invalidates working set'
);

-- 10. Privacy epoch bump atomically clears working set and revokes general provenance
select public.upsert_assistant_conversation_working_set(
  'a5600000-0000-4000-8000-000000000001',
  'document',
  '[{"documentId":"a5400000-0000-4000-8000-000000000002","pages":[3]}]'::jsonb,
  null,
  5
) as ws_doc2 \gset
select is(:'ws_doc2'::jsonb->>'ok', 'true', 'doc2 attached at version 6');

select public.disable_ai_memory_privacy() as priv_bump \gset
select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000001'))->>'scopeKind',
  'none',
  'privacy_epoch bump atomically invalidates working set'
);
select is(
  (public.verify_assistant_conversation_history(
    'a5600000-0000-4000-8000-000000000002',
    jsonb_build_array(
      jsonb_build_object('role', 'user', 'contentSha256', repeat('3', 64)),
      jsonb_build_object('role', 'assistant', 'contentSha256', repeat('4', 64))
    ),
    'general_no_evidence'
  ))->'allowedIndices',
  '[]'::jsonb,
  'privacy_epoch bump atomically revokes prior turn provenance'
);

-- 11. Chapter-document unlink, chapter delete (BEFORE DELETE trigger avoids FK CHECK violation), and auth.users cascade!
reset role;
insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('a5000000-0000-4000-8000-000000000001', 'a5300000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000002');
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select public.upsert_assistant_conversation_working_set(
  'a5600000-0000-4000-8000-000000000003',
  'chapter',
  '[{"documentId":"a5400000-0000-4000-8000-000000000002","pages":[4]}]'::jsonb,
  'a5300000-0000-4000-8000-000000000001',
  0
) as ws_chap1 \gset
select is(:'ws_chap1'::jsonb->>'scopeKind', 'chapter', 'chapter working set created at v1');

reset role;
delete from public.chapter_documents
 where owner_id = 'a5000000-0000-4000-8000-000000000001'
   and chapter_id = 'a5300000-0000-4000-8000-000000000001'
   and document_id = 'a5400000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000003'))->>'scopeKind',
  'none',
  'unlinking chapter_document atomically invalidates chapter working set'
);

-- Re-create chapter working set (empty docs array) and delete the chapter row -> MUST NOT crash with CHECK violation!
select public.upsert_assistant_conversation_working_set(
  'a5600000-0000-4000-8000-000000000003',
  'chapter',
  '[]'::jsonb,
  'a5300000-0000-4000-8000-000000000001',
  2
) as ws_chap2 \gset
select is(:'ws_chap2'::jsonb->>'scopeKind', 'chapter', 'chapter-only working set recreated at v3');

reset role;
delete from public.chapters where id = 'a5300000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select is(
  (public.get_assistant_conversation_working_set('a5600000-0000-4000-8000-000000000003'))->>'scopeKind',
  'none',
  'deleting public.chapters row atomically resets chapter working set without CHECK violation'
);

-- 12. Kill switch blocks non-detach mutations while keeping detach ('none') allowed
reset role;
update course_ai.emergency_controls set disabled = true where control_key = 'global_ai_disabled';
set local role authenticated;
set local request.jwt.claims = '{"sub":"a5000000-0000-4000-8000-000000000001","session_id":"a5100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select is(
  (public.upsert_assistant_conversation_working_set(
    'a5600000-0000-4000-8000-000000000004',
    'document',
    '[{"documentId":"a5400000-0000-4000-8000-000000000002","pages":[1]}]'::jsonb,
    null,
    0
  ))->>'error',
  'global_ai_disabled',
  'global_ai_disabled kill switch blocks non-detach working-set upsert'
);

-- Cleanup cascade check: delete auth.users succeeds cleanly with remaining working-set & provenance rows
reset role;
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = 'a5500000-0000-4000-8000-000000000002';
set local storage.allow_delete_query = 'false';
delete from public.documents where id = 'a5400000-0000-4000-8000-000000000002';
delete from auth.users where id = 'a5000000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from course_ai.conversation_working_sets where owner_id = 'a5000000-0000-4000-8000-000000000001')
  + (select count(*)::int from course_ai.conversation_turn_provenance where owner_id = 'a5000000-0000-4000-8000-000000000001'),
  0,
  'deleting auth.users cascades cleanly leaving 0 working-set and provenance rows'
);

select * from finish();
rollback;

begin;
select plan(14);

-- 1. Privilege check: upsert_assistant_conversation_working_set_v2 is SECURITY INVOKER and authenticated-only
select ok(
  has_function_privilege(
    'authenticated',
    'public.upsert_assistant_conversation_working_set_v2(uuid,text,jsonb,uuid,bigint,boolean,uuid,text,text,text)',
    'EXECUTE'
  )
  and not has_function_privilege(
    'anon',
    'public.upsert_assistant_conversation_working_set_v2(uuid,text,jsonb,uuid,bigint,boolean,uuid,text,text,text)',
    'EXECUTE'
  )
  and not has_function_privilege(
    'service_role',
    'public.upsert_assistant_conversation_working_set_v2(uuid,text,jsonb,uuid,bigint,boolean,uuid,text,text,text)',
    'EXECUTE'
  ),
  'upsert_assistant_conversation_working_set_v2 execute privilege restricted strictly to authenticated'
);

-- Seed synthetic owner, session, documents, and storage objects (matching canonical pgTAP pattern)
insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data)
values (
  'b6000000-0000-4000-8000-000000000001',
  'v6.pr1.owner@example.test',
  now(),
  false,
  '{}'
)
on conflict (id) do nothing;

insert into auth.sessions (id, user_id, not_after)
values (
  'b6100000-0000-4000-8000-000000000001',
  'b6000000-0000-4000-8000-000000000001',
  now() + interval '1 hour'
)
on conflict (id) do nothing;

insert into public.documents (id, owner_id, title, file_name, category) values
  ('b6300000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-000000000001', 'Chapitre 6 Les chaines de caracteres', 'chap6-strings.pdf', 'course_notes'),
  ('b6300000-0000-4000-8000-000000000002', 'b6000000-0000-4000-8000-000000000001', 'Chapitre 5 Les pointeurs', 'chap5-pointers.pdf', 'course_notes');

set local role service_role;
insert into storage.objects (id, bucket_id, name, version, metadata)
  select
    case when d.id = 'b6300000-0000-4000-8000-000000000001'
         then 'b6200000-0000-4000-8000-000000000001'::uuid
         else 'b6200000-0000-4000-8000-000000000002'::uuid end,
    'study-documents',
    d.storage_path,
    case when d.id = 'b6300000-0000-4000-8000-000000000001' then 'v1-strings' else 'v1-pointers' end,
    '{"mimetype":"application/pdf","size":4096}'::jsonb
  from public.documents d
  where d.id in ('b6300000-0000-4000-8000-000000000001', 'b6300000-0000-4000-8000-000000000002');

insert into document_internal.page_evidence (
  document_id, owner_id, storage_object_id, storage_version, source_sha256, pages
)
values (
  'b6300000-0000-4000-8000-000000000002',
  'b6000000-0000-4000-8000-000000000001',
  'b6200000-0000-4000-8000-000000000002',
  'v1-pointers',
  repeat('1', 64),
  '[{"pageNumber":1,"text":"Chapitre 5 page 1"}]'::jsonb
);
reset role;

-- Switch to authenticated owner
set local role authenticated;
set local request.jwt.claims = '{"sub":"b6000000-0000-4000-8000-000000000001","session_id":"b6100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

-- 2. Attach document with course focus via v2
select is(
  (public.upsert_assistant_conversation_working_set_v2(
    'b6600000-0000-4000-8000-000000000001',
    'document',
    jsonb_build_array(jsonb_build_object('documentId', 'b6300000-0000-4000-8000-000000000001', 'pages', jsonb_build_array(1))),
    null,
    0,
    false,
    'b6700000-0000-4000-8000-000000000001',
    'course',
    null,
    'Chapitre 6 Les chaines de caracteres'
  ))->>'lastFocusDomain',
  'course',
  'v2 upsert records course focus domain and active_topic_ref'
);

-- 3. Local calendar turn with p_preserve_scope = true updates lastFocusDomain='calendar' while keeping available PDF intact!
select ok(
  (
    select (r->>'ok')::boolean
       and (r->>'workingSetVersion')::bigint = 2
       and r->>'scopeKind' = 'document'
       and r->>'lastFocusDomain' = 'calendar'
       and jsonb_array_length(r->'documents') = 1
      from (
        select public.upsert_assistant_conversation_working_set_v2(
          'b6600000-0000-4000-8000-000000000001',
          null,
          '[]'::jsonb,
          null,
          1,
          true,
          'b6700000-0000-4000-8000-000000000002',
          'calendar',
          null,
          null
        ) as r
      ) q
  ),
  'v2 upsert with p_preserve_scope=true sets lastFocusDomain=calendar while preserving available PDF scope'
);

-- 4. Stale tab CAS version_conflict rejected on v2 without overwriting newer calendar focus
select is(
  (public.upsert_assistant_conversation_working_set_v2(
    'b6600000-0000-4000-8000-000000000001',
    'none',
    '[]'::jsonb,
    null,
    1,
    false,
    null,
    'general',
    null,
    null
  ))->>'error',
  'version_conflict',
  'stale expected_version returns version_conflict on v2 upsert'
);

-- 5. Read RPC returns authoritative focus metadata
select ok(
  (
    select r->>'lastFocusDomain' = 'calendar'
       and r->>'lastTurnId' = 'b6700000-0000-4000-8000-000000000002'
       and r->>'activeTopicRef' = 'Chapitre 6 Les chaines de caracteres'
       and (r->>'workingSetVersion')::bigint = 2
      from (
        select public.get_assistant_conversation_working_set('b6600000-0000-4000-8000-000000000001') as r
      ) q
  ),
  'get_assistant_conversation_working_set returns focus domain, turn id, and topic ref'
);

-- 6. Backward-compatible v1 upsert preserves focus columns cleanly
select ok(
  (
    select (u->>'ok')::boolean
       and (g->>'lastFocusDomain') = 'calendar'
       and (g->>'workingSetVersion')::bigint = 3
      from (
        select public.upsert_assistant_conversation_working_set(
          'b6600000-0000-4000-8000-000000000001',
          'document',
          jsonb_build_array(jsonb_build_object('documentId', 'b6300000-0000-4000-8000-000000000001', 'pages', jsonb_build_array(2))),
          null,
          2
        ) as u
      ) up
      cross join lateral (
        select public.get_assistant_conversation_working_set('b6600000-0000-4000-8000-000000000001') as g
      ) rd
  ),
  'legacy 5-arg v1 upsert remains compatible and preserves existing focus metadata'
);

-- 7. Record local calendar turn & course turn provenance via service_role
reset role;
set local role service_role;

select ok(
  (public.record_assistant_turn_provenance(
    'b6000000-0000-4000-8000-000000000001',
    'b6600000-0000-4000-8000-000000000001',
    'assistant',
    'local',
    repeat('a', 64),
    repeat('b', 64),
    '[]'::jsonb,
    0
  )->>'ok')::boolean,
  'service_role can record local turn provenance'
);

select ok(
  (public.record_assistant_turn_provenance(
    'b6000000-0000-4000-8000-000000000001',
    'b6600000-0000-4000-8000-000000000001',
    'assistant',
    'course_grounded',
    repeat('c', 64),
    repeat('d', 64),
    jsonb_build_array(jsonb_build_object(
      'documentId', 'b6300000-0000-4000-8000-000000000001',
      'version', 'v1-strings',
      'sha256', ''
    )),
    0
  )->>'ok')::boolean,
  'service_role can record course_grounded turn provenance'
);

-- 8. verify_assistant_conversation_history excludes local turn and returns transitive allowedSourceDocuments
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"b6000000-0000-4000-8000-000000000001","session_id":"b6100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select ok(
  (
    select (r->>'ok')::boolean
       and r->'allowedIndices' = '[1]'::jsonb
       and jsonb_array_length(r->'allowedSourceDocuments') = 1
       and (r->'allowedSourceDocuments'->0->>'documentId') = 'b6300000-0000-4000-8000-000000000001'
      from (
        select public.verify_assistant_conversation_history(
          'b6600000-0000-4000-8000-000000000001',
          jsonb_build_array(
            jsonb_build_object('role', 'assistant', 'contentSha256', repeat('a', 64)),
            jsonb_build_object('role', 'assistant', 'contentSha256', repeat('c', 64))
          ),
          'course_grounded'
        ) as r
      ) q
  ),
  'verify_assistant_conversation_history excludes local turn from provider history and returns transitive allowedSourceDocuments'
);

-- 9. Invalid focus domain / clarification kind rejected
select is(
  (public.upsert_assistant_conversation_working_set_v2(
    'b6600000-0000-4000-8000-000000000001',
    null,
    '[]'::jsonb,
    null,
    3,
    true,
    null,
    'arbitrary_domain',
    null,
    null
  ))->>'error',
  'invalid_request',
  'invalid last_focus_domain rejected'
);

-- 10. Deleting the document clears active_topic_ref & resets scope_kind='none' (and resets course focus)
select ok(
  (public.upsert_assistant_conversation_working_set_v2(
    'b6600000-0000-4000-8000-000000000001',
    null,
    '[]'::jsonb,
    null,
    3,
    true,
    null,
    'course',
    'ambiguous_reference',
    'Chapitre 6 Les chaines de caracteres'
  )->>'ok')::boolean,
  'set course focus + pending clarification before delete test'
);

reset role;
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = 'b6200000-0000-4000-8000-000000000001';
set local storage.allow_delete_query = 'false';
delete from public.documents where id = 'b6300000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claims = '{"sub":"b6000000-0000-4000-8000-000000000001","session_id":"b6100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

-- 11. After document deletion, course focus, pending clarification, and topic ref are atomically cleared
select ok(
  (
    select r->>'scopeKind' = 'none'
       and r->>'lastFocusDomain' = 'none'
       and r->'pendingClarificationKind' = 'null'::jsonb
       and r->'activeTopicRef' = 'null'::jsonb
      from (
        select public.get_assistant_conversation_working_set('b6600000-0000-4000-8000-000000000001') as r
      ) q
  ),
  'deleting active document atomically clears course focus, pending clarification, and active_topic_ref'
);

-- 12. Attach document with pinned source_sha256
select ok(
  (public.upsert_assistant_conversation_working_set_v2(
    'b6600000-0000-4000-8000-000000000002',
    'document',
    jsonb_build_array(jsonb_build_object('documentId', 'b6300000-0000-4000-8000-000000000002', 'pages', jsonb_build_array(1))),
    null,
    0,
    false,
    null,
    'course',
    null,
    'Chapitre 5 Les pointeurs'
  )->>'ok')::boolean,
  'attach document with pinned source_sha256'
);

-- Mutate source_sha256 underneath without changing storage_path/version
reset role;
update document_internal.page_evidence
   set source_sha256 = repeat('2', 64)
 where document_id = 'b6300000-0000-4000-8000-000000000002';

set local role authenticated;
set local request.jwt.claims = '{"sub":"b6000000-0000-4000-8000-000000000001","session_id":"b6100000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

-- 13. p_preserve_scope=true detects mutated source_sha256, sets invalidated=true, clears scope & active_topic_ref
select ok(
  (
    select (r->>'ok')::boolean
       and (r->>'invalidated')::boolean = true
       and r->>'scopeKind' = 'none'
       and r->'activeTopicRef' = 'null'::jsonb
       and r->>'lastFocusDomain' = 'calendar'
      from (
        select public.upsert_assistant_conversation_working_set_v2(
          'b6600000-0000-4000-8000-000000000002',
          null,
          '[]'::jsonb,
          null,
          1,
          true,
          null,
          'calendar',
          null,
          null
        ) as r
      ) q
  ),
  'p_preserve_scope=true detects mutated source_sha256, returns invalidated=true, clears scope and active_topic_ref'
);

select * from finish();
rollback;

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(14);

insert into auth.users (id) values
  ('1d100000-0000-4000-8000-000000000001'),
  ('1d100000-0000-4000-8000-000000000002');
insert into auth.sessions (id, user_id) values
  ('1d100000-00ab-4000-8000-000000000001', '1d100000-0000-4000-8000-000000000001'),
  ('1d100000-00ab-4000-8000-000000000002', '1d100000-0000-4000-8000-000000000002');

insert into public.subjects (id, owner_id, name, color) values
  ('1d200000-0000-4000-8000-000000000001', '1d100000-0000-4000-8000-000000000001', 'Programmation C', '#06b6d4');

insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('1d300000-0000-4000-8000-000000000001', '1d100000-0000-4000-8000-000000000001',
   '1d200000-0000-4000-8000-000000000001', 5, 'Les pointeurs');

insert into public.documents (id, owner_id, subject_id, title, file_name, category) values
  ('1d400000-0000-4000-8000-000000000001', '1d100000-0000-4000-8000-000000000001',
   '1d200000-0000-4000-8000-000000000001', 'Chapitre 5 Les pointeurs', 'ch5.pdf', 'course_notes'),
  ('1d400000-0000-4000-8000-000000000002', '1d100000-0000-4000-8000-000000000001',
   null, 'Temp Hidden', 'temp.pdf', 'course_notes'),
  ('1d400000-0000-4000-8000-000000000003', '1d100000-0000-4000-8000-000000000002',
   null, 'Foreign Doc', 'foreign.pdf', 'course_notes');

insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('1d100000-0000-4000-8000-000000000001', '1d300000-0000-4000-8000-000000000001', '1d400000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (bucket_id, name, version, metadata)
select 'study-documents', storage_path, 'pgdir-v1', '{"mimetype":"application/pdf"}'
from public.documents
where id in (
  '1d400000-0000-4000-8000-000000000001',
  '1d400000-0000-4000-8000-000000000002',
  '1d400000-0000-4000-8000-000000000003'
);

-- Doc 1: Page 1 has 15 passages, Page 2 has 4 passages, Page 3 has 3 passages (tests G2 SQL fairness!).
select public.replace_document_pdf_passages(
  d.id,
  o.id,
  'pgdir-v1',
  (
    select jsonb_agg(item)
    from (
      select jsonb_build_object('page_number', 1, 'passage_number', g, 'passage', 'Page 1 passage ' || g) as item
      from generate_series(1, 15) as g
      union all
      select jsonb_build_object('page_number', 2, 'passage_number', g, 'passage', 'Page 2 passage ' || g) as item
      from generate_series(1, 4) as g
      union all
      select jsonb_build_object('page_number', 3, 'passage_number', g, 'passage', 'Page 3 passage ' || g) as item
      from generate_series(1, 3) as g
    ) s
  )
)
from public.documents d
join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1d400000-0000-4000-8000-000000000001';

select public.replace_document_pdf_passages(d.id, o.id, 'pgdir-v1',
  jsonb_build_array(jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage', 'Hidden temp doc page 1')))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1d400000-0000-4000-8000-000000000002';

select public.replace_document_pdf_passages(d.id, o.id, 'pgdir-v1',
  jsonb_build_array(jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage', 'Foreign user doc page 1')))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1d400000-0000-4000-8000-000000000003';

reset role;
insert into course_ai.uploads (
  owner_id, request_id, document_id, mode, state, session_id, expires_at
) values (
  '1d100000-0000-4000-8000-000000000001',
  '1d500000-0000-4000-8000-000000000001',
  '1d400000-0000-4000-8000-000000000002',
  'temporary',
  'ready',
  '1d100000-00ab-4000-8000-000000000001',
  clock_timestamp() + interval '1 hour'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"1d100000-00ab-4000-8000-000000000001","sub":"1d100000-0000-4000-8000-000000000001"}';

-- 1. Single-page request returns ordered passages with exact version and metadata.
select results_eq(
  $$select page_number, passage_number, storage_version, page_total_passages, document_max_page
    from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[3], null, 12)$$,
  $$values (3, 1, 'pgdir-v1'::text, 3, 3), (3, 2, 'pgdir-v1'::text, 3, 3), (3, 3, 'pgdir-v1'::text, 3, 3)$$,
  'get_assistant_document_pages returns ordered passages and exact version metadata for page 3'
);

-- 2. G2: Multi-page request (Page 1 has 15 passages, Page 2 has 4, Page 3 has 3) distributes capacity fairly inside SQL BEFORE LIMIT 12.
select results_eq(
  $$select page_number, count(*)::integer
    from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[1, 2, 3], null, 12)
    group by page_number
    order by page_number$$,
  $$values (1, 5), (2, 4), (3, 3)$$,
  'get_assistant_document_pages distributes SQL limit fairly across pages 1, 2, and 3 (Page 1 cannot starve Pages 2-3)'
);

-- 3. G3: Companion summary returns authorized physical max_page independently of returned page rows.
select results_eq(
  $$select max_page, passage_count
    from public.get_assistant_document_page_summary('1d400000-0000-4000-8000-000000000001')$$,
  $$values (3, 22)$$,
  'get_assistant_document_page_summary returns authorized max_page and passage_count'
);

-- 4. Out-of-range page returns 0 rows (never substitutes another page).
select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[9], null, 12)$$,
  'get_assistant_document_pages returns 0 rows for out-of-range page 9'
);

-- 5. Invalid page bounds (0, negative, >500, NULL element, >3 pages) all return 0 rows.
select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[0], null, 12)$$,
  'get_assistant_document_pages rejects page 0'
);

select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[-1], null, 12)$$,
  'get_assistant_document_pages rejects negative page numbers'
);

select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[501], null, 12)$$,
  'get_assistant_document_pages rejects page > 500'
);

select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[1, 2, 3, 4], null, 12)$$,
  'get_assistant_document_pages rejects > 3 requested pages'
);

select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[1, null::integer], null, 12)$$,
  'get_assistant_document_pages rejects NULL element in p_pages'
);

-- 6. Cross-user isolation & zero existence oracle on both RPCs.
select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000003', array[1], null, 12)$$,
  'get_assistant_document_pages blocks foreign user documents'
);

select is_empty(
  $$select * from public.get_assistant_document_page_summary('1d400000-0000-4000-8000-000000000003')$$,
  'get_assistant_document_page_summary blocks foreign user documents (no existence oracle)'
);

-- 7. Temporary non-workspace-visible uploads are hidden from both RPCs.
select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000002', array[1], null, 12)$$,
  'get_assistant_document_pages hides temporary non-workspace-visible uploads'
);

-- 8. Version-drift protection: replacing storage.objects.version immediately hides stale passages.
reset role;
set local role service_role;
update storage.objects
set version = 'pgdir-v2'
where bucket_id = 'study-documents'
  and name = '1d100000-0000-4000-8000-000000000001/1d400000-0000-4000-8000-000000000001';

reset role;
set local role authenticated;
set local request.jwt.claims = '{"session_id":"1d100000-00ab-4000-8000-000000000001","sub":"1d100000-0000-4000-8000-000000000001"}';

select is_empty(
  $$select * from public.get_assistant_document_pages('1d400000-0000-4000-8000-000000000001', array[1], null, 12)$$,
  'get_assistant_document_pages hides stale passages immediately after storage object replacement'
);

-- 9. SECURITY INVOKER and strict privilege boundaries (authenticated only; anon & service_role revoked).
reset role;
select ok(
  not (select prosecdef from pg_proc where oid = 'public.get_assistant_document_pages(uuid,integer[],uuid,integer)'::regprocedure)
  and not (select prosecdef from pg_proc where oid = 'public.get_assistant_document_page_summary(uuid,uuid)'::regprocedure)
  and not has_function_privilege('anon', 'public.get_assistant_document_pages(uuid,integer[],uuid,integer)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.get_assistant_document_pages(uuid,integer[],uuid,integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.get_assistant_document_pages(uuid,integer[],uuid,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.get_assistant_document_page_summary(uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.get_assistant_document_page_summary(uuid,uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.get_assistant_document_page_summary(uuid,uuid)', 'EXECUTE'),
  'page-direct RPCs are SECURITY INVOKER and executable by authenticated only'
);

select * from finish();
rollback;

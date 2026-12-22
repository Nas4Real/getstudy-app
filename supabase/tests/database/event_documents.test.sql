begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(21);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000041'),
  ('00000000-0000-4000-8000-000000000042');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000041';

insert into public.profiles (time_zone) values ('UTC');
insert into public.subjects (name, color) values ('Analyse', '#38bdf8');
select set_config('getstudy.ed_subject', (select id::text from public.subjects), true);

insert into public.chapters (subject_id, number, title, level)
values (current_setting('getstudy.ed_subject')::uuid, 1, 'Series', 'intermediate');
select set_config('getstudy.ed_chapter', (select id::text from public.chapters), true);

insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
values (current_setting('getstudy.ed_subject')::uuid, 'DS Analyse', 'exam',
  now() + interval '2 hours', now() + interval '4 hours', 'UTC');
select set_config('getstudy.ed_exam', (select id::text from public.calendar_events where kind = 'exam'), true);

insert into public.exam_chapters (subject_id, exam_id, chapter_id)
values (
  current_setting('getstudy.ed_subject')::uuid,
  current_setting('getstudy.ed_exam')::uuid,
  current_setting('getstudy.ed_chapter')::uuid
);

insert into public.documents (title, file_name, category, subject_id)
values ('Series Sheet', 'series.pdf', 'summary', current_setting('getstudy.ed_subject')::uuid);
select set_config('getstudy.ed_doc', (select id::text from public.documents), true);
select set_config('getstudy.ed_path', (select storage_path from public.documents), true);

-- Finalize the storage object so the document is visible in library_documents
insert into storage.objects (bucket_id, name, metadata)
values ('study-documents', current_setting('getstudy.ed_path'), '{"size": 1024, "mimetype": "application/pdf"}'::jsonb);

select lives_ok($$
  insert into public.event_documents (event_id, document_id)
  values (current_setting('getstudy.ed_exam')::uuid, current_setting('getstudy.ed_doc')::uuid)
$$, 'Owner can attach their own library document to their exam');

select lives_ok($$
  insert into public.chapter_documents (chapter_id, document_id)
  values (current_setting('getstudy.ed_chapter')::uuid, current_setting('getstudy.ed_doc')::uuid)
$$, 'Owner can also link the same document to a tested chapter');

select is(
  (select count(*)::int from public.event_library_documents where event_id = current_setting('getstudy.ed_exam')::uuid),
  1,
  'Direct event attachment appears in event_library_documents'
);

select is(
  (public.get_calendar_dashboard() -> 'upcomingExams' -> 0 ->> 'attached_files_count')::int,
  1,
  'Dashboard counts a document linked both directly and via chapter once (distinct)'
);

delete from public.event_documents
where event_id = current_setting('getstudy.ed_exam')::uuid
  and document_id = current_setting('getstudy.ed_doc')::uuid;

select is(
  (public.get_calendar_dashboard() -> 'upcomingExams' -> 0 ->> 'attached_files_count')::int,
  1,
  'Removing only the direct link leaves dashboard count at 1 while chapter link remains'
);

delete from public.chapter_documents
where chapter_id = current_setting('getstudy.ed_chapter')::uuid
  and document_id = current_setting('getstudy.ed_doc')::uuid;

select is(
  (public.get_calendar_dashboard() -> 'upcomingExams' -> 0 ->> 'attached_files_count')::int,
  0,
  'Removing the final chapter link brings dashboard count to 0'
);

-- Re-attach directly to verify cross-owner isolation and cascade deletion
insert into public.event_documents (event_id, document_id)
values (current_setting('getstudy.ed_exam')::uuid, current_setting('getstudy.ed_doc')::uuid);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000042';
select is_empty(
  $$select event_id from public.event_documents$$,
  'Another student cannot read event_documents'
);
select is_empty(
  $$select event_id from public.event_library_documents$$,
  'Another student cannot read event_library_documents'
);

insert into public.subjects (name, color) values ('Other', '#10b981');
insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
select id, 'Other session', 'university', now() + interval '1 hour', now() + interval '2 hours', 'UTC'
from public.subjects;

select throws_ok($$
  insert into public.event_documents (event_id, document_id)
  values (
    (select id from public.calendar_events where title = 'Other session'),
    current_setting('getstudy.ed_doc')::uuid
  )
$$, '42501', null, 'Another student cannot attach the owner document to their own event');

select throws_ok($$
  insert into public.event_documents (event_id, document_id)
  values (
    current_setting('getstudy.ed_exam')::uuid,
    current_setting('getstudy.ed_doc')::uuid
  )
$$, '42501', null, 'Another student cannot attach to another student event');

select ok(
  not has_table_privilege('anon', 'public.event_documents', 'SELECT')
    and not has_table_privilege('anon', 'public.event_library_documents', 'SELECT'),
  'Anonymous callers have no access to event_documents or event_library_documents'
);

-- Back to owner: verify server-side attachable library search past 100 files, tied timestamps, and cursor paging
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000041';

-- Seed 105 same-subject docs + 3 NULL-subject docs + 3 other-subject docs (111 total attachable)
insert into public.subjects (name, color) values ('Physique', '#f59e0b');
select set_config('getstudy.ed_subject_other', (select id::text from public.subjects where name = 'Physique'), true);

reset role;
with seeded as (
  insert into public.documents (owner_id, title, file_name, category, subject_id, created_at)
  select
    '00000000-0000-4000-8000-000000000041'::uuid,
    case when g = 1 then 'Needle Beyond Hundred' else 'Filler Doc ' || lpad(g::text, 3, '0') end,
    case when g = 1 then 'needle_old.pdf' else 'filler_' || g::text || '.pdf' end,
    'course_notes',
    current_setting('getstudy.ed_subject')::uuid,
    case
      when g between 50 and 60 then timestamptz '2026-10-15 12:00:00+00'
      else timestamptz '2026-10-01 00:00:00+00' + (g * interval '1 hour')
    end
  from generate_series(1, 105) g
  union all
  select
    '00000000-0000-4000-8000-000000000041'::uuid,
    'Uncategorized Doc ' || g::text,
    'uncat_' || g::text || '.pdf',
    'summary',
    null::uuid,
    timestamptz '2026-12-01 00:00:00+00' + (g * interval '1 hour')
  from generate_series(1, 3) g
  union all
  select
    '00000000-0000-4000-8000-000000000041'::uuid,
    'Other Subject Doc ' || g::text,
    'other_' || g::text || '.pdf',
    'summary',
    current_setting('getstudy.ed_subject_other')::uuid,
    timestamptz '2026-12-02 00:00:00+00' + (g * interval '1 hour')
  from generate_series(1, 3) g
  returning id, storage_path
)
insert into storage.objects (bucket_id, name, metadata)
select 'study-documents', storage_path, '{"size": 512, "mimetype": "application/pdf"}'::jsonb
from seeded;

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000041';

select is(
  (select count(*)::int from public.search_attachable_library_documents(
    p_event_id => current_setting('getstudy.ed_exam')::uuid,
    p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
    p_search => 'needle beyond',
    p_limit => 25
  )),
  1,
  'Server-side attachable library search finds a document beyond the newest 100 files'
);

select is(
  (select count(*)::int from public.search_attachable_library_documents(
    p_event_id => current_setting('getstudy.ed_exam')::uuid,
    p_search => 'Series Sheet',
    p_limit => 25
  )),
  0,
  'Server-side search excludes documents already directly attached to the event'
);

select is(
  (select preferred_match from public.search_attachable_library_documents(
    p_event_id => current_setting('getstudy.ed_exam')::uuid,
    p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
    p_limit => 1
  )),
  true,
  'Preferred-subject documents sort strictly before newer NULL-subject and other-subject documents'
);

select is(
  (select count(*)::int from public.search_attachable_library_documents(
    p_event_id => current_setting('getstudy.ed_exam')::uuid,
    p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
    p_search => 'Uncategorized',
    p_limit => 25
  ) where preferred_match is false),
  3,
  'Documents with NULL subject_id return preferred_match = false (never NULL)'
);

select is(
  (
    with page1 as (
      select * from public.search_attachable_library_documents(
        p_event_id => current_setting('getstudy.ed_exam')::uuid,
        p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
        p_limit => 50
      )
    ),
    last1 as (
      select preferred_match, created_at, id from page1 offset 49 limit 1
    ),
    page2 as (
      select p.* from last1 lr,
      lateral public.search_attachable_library_documents(
        p_event_id => current_setting('getstudy.ed_exam')::uuid,
        p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
        p_limit => 50,
        p_cursor_preferred => lr.preferred_match,
        p_cursor_created_at => lr.created_at,
        p_cursor_id => lr.id
      ) p
    ),
    last2 as (
      select preferred_match, created_at, id from page2 offset 49 limit 1
    ),
    page3 as (
      select p.* from last2 lr,
      lateral public.search_attachable_library_documents(
        p_event_id => current_setting('getstudy.ed_exam')::uuid,
        p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
        p_limit => 50,
        p_cursor_preferred => lr.preferred_match,
        p_cursor_created_at => lr.created_at,
        p_cursor_id => lr.id
      ) p
    ),
    combined as (
      select id from page1
      union all
      select id from page2
      union all
      select id from page3
    )
    select count(distinct id)::int from combined
  ),
  111,
  'Full 3-page keyset pagination across preferred, tied timestamps, other-subject, and NULL-subject rows yields all 111 distinct documents'
);

select is(
  (
    with page1 as (
      select * from public.search_attachable_library_documents(
        p_event_id => current_setting('getstudy.ed_exam')::uuid,
        p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
        p_limit => 50
      )
    ),
    last1 as (
      select preferred_match, created_at, id from page1 offset 49 limit 1
    ),
    page2 as (
      select p.* from last1 lr,
      lateral public.search_attachable_library_documents(
        p_event_id => current_setting('getstudy.ed_exam')::uuid,
        p_preferred_subject_id => current_setting('getstudy.ed_subject')::uuid,
        p_limit => 50,
        p_cursor_preferred => lr.preferred_match,
        p_cursor_created_at => lr.created_at,
        p_cursor_id => lr.id
      ) p
    )
    select count(*)::int from (select id from page1 intersect select id from page2) dupes
  ),
  0,
  'Keyset cursor pagination across tied timestamps produces zero duplicates'
);

select throws_ok($$
  select * from public.search_attachable_library_documents(
    p_cursor_id => '00000000-0000-4000-8000-000000000099'::uuid
  )
$$, '22023', null, 'Incomplete pagination cursor is rejected');

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000042';
select is_empty(
  $$select id from public.search_attachable_library_documents(p_search => 'needle')$$,
  'Another student cannot find owner documents through search_attachable_library_documents'
);

select ok(
  not has_function_privilege('anon', 'public.search_attachable_library_documents(uuid,uuid,text,integer,boolean,timestamptz,uuid)', 'EXECUTE'),
  'Anonymous callers cannot call search_attachable_library_documents'
);

-- Deleting the exam cascades event_documents
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000041';
delete from public.calendar_events where id = current_setting('getstudy.ed_exam')::uuid;
select is_empty(
  $$select event_id from public.event_documents$$,
  'Deleting an event cascades and removes its event_documents rows'
);

select * from finish();
rollback;

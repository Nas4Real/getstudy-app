begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(22);

insert into auth.users (id) values
  ('17100000-0000-4000-8000-000000000001'),
  ('17100000-0000-4000-8000-000000000002');
insert into auth.sessions (id, user_id) values
  ('17100000-00ab-4000-8000-000000000001', '17100000-0000-4000-8000-000000000001'),
  ('17100000-00ab-4000-8000-000000000002', '17100000-0000-4000-8000-000000000002');

insert into public.subjects (id, owner_id, name, color) values
  ('17200000-0000-4000-8000-000000000001', '17100000-0000-4000-8000-000000000001', 'Analyse Mathématique', '#06b6d4'),
  ('17200000-0000-4000-8000-000000000002', '17100000-0000-4000-8000-000000000001', 'Physique', '#f59e0b');

insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('17300000-0000-4000-8000-000000000001', '17100000-0000-4000-8000-000000000001',
   '17200000-0000-4000-8000-000000000001', 2, 'Séries de Fourier');

insert into public.documents (id, owner_id, subject_id, title, file_name, category) values
  ('17400000-0000-4000-8000-000000000001', '17100000-0000-4000-8000-000000000001',
   '17200000-0000-4000-8000-000000000001', 'TD2 Séries', 'TD2_Series_de_Fourier_Final.pdf', 'problem_set'),
  ('17400000-0000-4000-8000-000000000002', '17100000-0000-4000-8000-000000000001',
   '17200000-0000-4000-8000-000000000002', U&'E\0301nergie', 'energie.pdf', 'course_notes'),
  ('17400000-0000-4000-8000-000000000003', '17100000-0000-4000-8000-000000000001',
   '17200000-0000-4000-8000-000000000001', 'Ch5 Équations Différentielles', 'Ch5.-Equations-Differentielles.pdf', 'course_notes'),
  ('17400000-0000-4000-8000-000000000004', '17100000-0000-4000-8000-000000000001',
   '17200000-0000-4000-8000-000000000001', 'Temp Hidden', 'temp_hidden.pdf', 'course_notes'),
  ('17400000-0000-4000-8000-000000000005', '17100000-0000-4000-8000-000000000002',
   null, 'Secret Parseval', 'secret_parseval.pdf', 'course_notes');

insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('17100000-0000-4000-8000-000000000001', '17300000-0000-4000-8000-000000000001', '17400000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (bucket_id, name, version, metadata)
select 'study-documents', storage_path, 'disc-v1', '{"mimetype":"application/pdf"}'
from public.documents
where id in (
  '17400000-0000-4000-8000-000000000001',
  '17400000-0000-4000-8000-000000000002',
  '17400000-0000-4000-8000-000000000003',
  '17400000-0000-4000-8000-000000000004',
  '17400000-0000-4000-8000-000000000005'
);

-- Seed passages for doc 1 (Fourier), doc 2 (Energie), doc 4 (hidden temp), doc 5 (Account B).
-- Doc 3 intentionally has NO passages (pending indexing).
select public.replace_document_pdf_passages(d.id, o.id, 'disc-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Exercice 3. Appliquer la formule de Parseval aux séries de Fourier.'),
    jsonb_build_object('page_number', 2, 'passage_number', 1, 'passage',
      'Théorème de Dirichlet pour la convergence ponctuelle.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '17400000-0000-4000-8000-000000000001';

select public.replace_document_pdf_passages(d.id, o.id, 'disc-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Exercice 3. Le joule est une unité fondamentale de conservation.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '17400000-0000-4000-8000-000000000002';

select public.replace_document_pdf_passages(d.id, o.id, 'disc-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Contenu confidentiel quasar uniquement dans le fichier temporaire.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '17400000-0000-4000-8000-000000000004';

select public.replace_document_pdf_passages(d.id, o.id, 'disc-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Formule secrète de Parseval appartenant au compte B avec mot nébuleuse.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '17400000-0000-4000-8000-000000000005';

update public.document_pdf_passages
set embedding = ('[1' || repeat(',0', 383) || ']')::extensions.vector(384)
where document_id = '17400000-0000-4000-8000-000000000002';

-- Mark document 4 as a hidden temporary course_ai upload so workspace_visible excludes it.
reset role;
insert into course_ai.uploads (
  owner_id, request_id, document_id, mode, state, session_id, expires_at
) values (
  '17100000-0000-4000-8000-000000000001',
  '17500000-0000-4000-8000-000000000001',
  '17400000-0000-4000-8000-000000000004',
  'temporary',
  'ready',
  '17100000-00ab-4000-8000-000000000001',
  clock_timestamp() + interval '1 hour'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"17100000-00ab-4000-8000-000000000001","sub":"17100000-0000-4000-8000-000000000001"}';

-- 1. Passage match discovers Fourier doc uniquely.
select results_eq(
  $$select document_id, has_passages from public.discover_assistant_documents('"parseval" OR "dirichlet"')$$,
  $$values ('17400000-0000-4000-8000-000000000001'::uuid, true)$$,
  'Passage lexical match discovers the student Fourier document uniquely'
);

-- 2. Filename underscore tokenization + accent folding matches TD2_Series_de_Fourier_Final.pdf.
select results_eq(
  $$select document_id, metadata_match from public.discover_assistant_documents('"td2" OR "fourier"')$$,
  $$values ('17400000-0000-4000-8000-000000000001'::uuid, true)$$,
  'Underscore-delimited filename and accent-folded metadata match TD2 Fourier'
);

-- 3. NFD title matches unaccented query.
select results_eq(
  $$select document_id, metadata_match from public.discover_assistant_documents('"energie"')$$,
  $$values ('17400000-0000-4000-8000-000000000002'::uuid, true)$$,
  'NFD French title matches unaccented query via metadata normalization'
);

-- 4. Unindexed document matches by metadata with has_passages = false.
select results_eq(
  $$select document_id, metadata_match, has_passages from public.discover_assistant_documents('"equations" OR "differentielles"')$$,
  $$values ('17400000-0000-4000-8000-000000000003'::uuid, true, false)$$,
  'Unindexed document surfaces with metadata_match = true and has_passages = false'
);

-- 5. Subject name matching discovers documents in that subject.
select is(
  (select count(*) from public.discover_assistant_documents('"analyse"')),
  2::bigint,
  'Subject name lookup discovers owned visible documents under Analyse Mathématique'
);

-- 5b. Optional p_document_ids restricts discovery in SQL to the supplied owned visible IDs.
select results_eq(
  $$select document_id from public.discover_assistant_documents(
      '"analyse"', null, 6, true,
      array['17400000-0000-4000-8000-000000000001'::uuid, '17400000-0000-4000-8000-000000000005'::uuid]
  )$$,
  $$values ('17400000-0000-4000-8000-000000000001'::uuid)$$,
  'p_document_ids restricts SQL discovery to the specified owned visible documents'
);

-- 6. Hidden temporary upload excluded from discovery.
select is_empty(
  $$select * from public.discover_assistant_documents('"quasar" OR "temp" OR "hidden"')$$,
  'Hidden temporary upload is excluded from automatic document discovery'
);

-- 7. Cross-account isolation on discovery.
select is_empty(
  $$select * from public.discover_assistant_documents('"nebuleuse" OR "nébuleuse" OR "secret"')$$,
  'Account A cannot discover Account B documents or passages'
);

-- 8. Multi-document match ranks document matching both passage AND metadata ahead of weaker single match.
select is(
  (select document_id from public.discover_assistant_documents('"exercice" OR "fourier"') limit 1),
  '17400000-0000-4000-8000-000000000001'::uuid,
  'Document matching both passage and metadata ranks first'
);

-- 9. Optional semantic vector discovers document even when lexical terms do not match.
select results_eq(
  $$select document_id, has_passages from public.discover_assistant_documents(
      '"thermodynamique"', '[1' || repeat(',0', 383) || ']')$$,
  $$values ('17400000-0000-4000-8000-000000000002'::uuid, true)$$,
  'Optional semantic vector discovers owned document without lexical overlap'
);

-- 10. Empty/whitespace query returns empty.
select is_empty(
  $$select * from public.discover_assistant_documents('   ')$$,
  'Whitespace-only query returns zero discovery rows'
);

-- 11. Invalid zero embedding vector raises 22023.
select throws_ok(
  $$select * from public.discover_assistant_documents('"joule"', '[0' || repeat(',0', 383) || ']')$$,
  '22023',
  'Query embedding cannot be zero',
  'Zero embedding vector is rejected in discover_assistant_documents'
);

-- 12. search_assistant_library retrieves across multiple owned document IDs.
select is(
  (select count(*) from public.search_assistant_library(
    '"exercice 3"',
    array['17400000-0000-4000-8000-000000000001'::uuid, '17400000-0000-4000-8000-000000000002'::uuid]
  )),
  2::bigint,
  'search_assistant_library returns matching passages across multiple owned documents'
);

-- 13. search_assistant_library excludes Account B document IDs and hidden temporary uploads.
select is_empty(
  $$select * from public.search_assistant_library(
      '"quasar" OR "nébuleuse" OR "parseval"',
      array['17400000-0000-4000-8000-000000000004'::uuid, '17400000-0000-4000-8000-000000000005'::uuid]
  )$$,
  'search_assistant_library blocks hidden temporary uploads and other accounts documents'
);

-- 14. search_assistant_library enforces max 5 document IDs bound.
select is_empty(
  $$select * from public.search_assistant_library(
      '"joule"',
      array[
        '17400000-0000-4000-8000-000000000001'::uuid,
        '17400000-0000-4000-8000-000000000002'::uuid,
        '17400000-0000-4000-8000-000000000003'::uuid,
        '17400000-0000-4000-8000-000000000004'::uuid,
        '17400000-0000-4000-8000-000000000005'::uuid,
        '17400000-0000-4000-8000-000000000006'::uuid
      ]
  )$$,
  'search_assistant_library returns empty when more than 5 document IDs are passed'
);

-- 15. search_assistant_library hybrid mode finds semantic match.
select results_eq(
  $$select document_id, page_number from public.search_assistant_library(
      '"thermodynamique"',
      array['17400000-0000-4000-8000-000000000001'::uuid, '17400000-0000-4000-8000-000000000002'::uuid],
      '[1' || repeat(',0', 383) || ']'
  )$$,
  $$values ('17400000-0000-4000-8000-000000000002'::uuid, 1)$$,
  'search_assistant_library supports hybrid semantic matching across candidate documents'
);

-- 16. Account B discovers only its own Parseval document.
set local request.jwt.claims = '{"session_id":"17100000-00ab-4000-8000-000000000002","sub":"17100000-0000-4000-8000-000000000002"}';
select results_eq(
  $$select document_id from public.discover_assistant_documents('"parseval"')$$,
  $$values ('17400000-0000-4000-8000-000000000005'::uuid)$$,
  'Account B discovers only its own matching document'
);

-- 17. Account B gets empty for Account A terms.
select is_empty(
  $$select * from public.discover_assistant_documents('"joule" OR "dirichlet"')$$,
  'Account B gets zero results for Account A terms'
);

-- 18. Deleting a storage object removes the document from discovery immediately.
reset role;
set local storage.allow_delete_query = 'true';
delete from storage.objects
where bucket_id = 'study-documents'
  and name = '17100000-0000-4000-8000-000000000001/17400000-0000-4000-8000-000000000001';
set local storage.allow_delete_query = 'false';

set local role authenticated;
set local request.jwt.claims = '{"session_id":"17100000-00ab-4000-8000-000000000001","sub":"17100000-0000-4000-8000-000000000001"}';
select is_empty(
  $$select * from public.discover_assistant_documents('"parseval" OR "dirichlet" OR "fourier"')$$,
  'Deleted storage object is immediately excluded from automatic discovery'
);

-- 19. Replacing storage version hides stale passages (has_passages becomes false).
reset role;
update storage.objects set version = 'disc-v2'
where bucket_id = 'study-documents'
  and name = '17100000-0000-4000-8000-000000000001/17400000-0000-4000-8000-000000000002';

set local role authenticated;
set local request.jwt.claims = '{"session_id":"17100000-00ab-4000-8000-000000000001","sub":"17100000-0000-4000-8000-000000000001"}';
select results_eq(
  $$select document_id, has_passages from public.discover_assistant_documents('"energie"')$$,
  $$values ('17400000-0000-4000-8000-000000000002'::uuid, false)$$,
  'Replaced file version hides stale passages and reports has_passages = false'
);

-- 20. Revoked/signed-out session loses discovery and library search access immediately (including metadata).
reset role;
delete from auth.sessions where id = '17100000-00ab-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"17100000-00ab-4000-8000-000000000001","sub":"17100000-0000-4000-8000-000000000001"}';
select is_empty(
  $$select * from public.discover_assistant_documents('"energie" OR "equations" OR "analyse"')$$,
  'Signed-out session cannot enumerate documents or metadata via discover_assistant_documents'
);

-- 21. Privileges: authenticated only (revoked from anon and service_role).
reset role;
select ok(
  not has_function_privilege('anon', 'public.discover_assistant_documents(text,text,integer,boolean,uuid[])', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.discover_assistant_documents(text,text,integer,boolean,uuid[])', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.discover_assistant_documents(text,text,integer,boolean,uuid[])', 'EXECUTE')
  and not has_function_privilege('anon', 'public.search_assistant_library(text,uuid[],text,integer)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.search_assistant_library(text,uuid[],text,integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.search_assistant_library(text,uuid[],text,integer)', 'EXECUTE'),
  'Discovery and library search RPCs are executable only by authenticated callers'
);

select * from finish();
rollback;

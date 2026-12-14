begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(18);

insert into auth.users (id) values
  ('1a100000-0000-4000-8000-000000000001'),
  ('1a100000-0000-4000-8000-000000000002');
insert into auth.sessions (id, user_id) values
  ('1a100000-00ab-4000-8000-000000000001', '1a100000-0000-4000-8000-000000000001'),
  ('1a100000-00ab-4000-8000-000000000002', '1a100000-0000-4000-8000-000000000002');

insert into public.subjects (id, owner_id, name, color) values
  ('1a200000-0000-4000-8000-000000000001', '1a100000-0000-4000-8000-000000000001', 'Analyse', '#06b6d4');

insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('1a300000-0000-4000-8000-000000000001', '1a100000-0000-4000-8000-000000000001',
   '1a200000-0000-4000-8000-000000000001', 1, 'Équations différentielles');

insert into public.documents (id, owner_id, subject_id, title, file_name, category) values
  ('1a400000-0000-4000-8000-000000000001', '1a100000-0000-4000-8000-000000000001',
   '1a200000-0000-4000-8000-000000000001', 'Cours EDL', 'cours_edl.pdf', 'course_notes'),
  ('1a400000-0000-4000-8000-000000000002', '1a100000-0000-4000-8000-000000000001',
   '1a200000-0000-4000-8000-000000000001', 'Hors Chapitre', 'hors.pdf', 'course_notes'),
  ('1a400000-0000-4000-8000-000000000003', '1a100000-0000-4000-8000-000000000001',
   null, 'Temp Hidden', 'temp.pdf', 'course_notes'),
  ('1a400000-0000-4000-8000-000000000004', '1a100000-0000-4000-8000-000000000002',
   null, 'Autre Compte', 'other.pdf', 'course_notes');

insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('1a100000-0000-4000-8000-000000000001', '1a300000-0000-4000-8000-000000000001', '1a400000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (bucket_id, name, version, metadata)
select 'study-documents', storage_path, 'corr-v1', '{"mimetype":"application/pdf"}'
from public.documents
where id in (
  '1a400000-0000-4000-8000-000000000001',
  '1a400000-0000-4000-8000-000000000002',
  '1a400000-0000-4000-8000-000000000003',
  '1a400000-0000-4000-8000-000000000004'
);

-- Doc 1 has multi-passage / cross-page accented math content.
select public.replace_document_pdf_passages(d.id, o.id, 'corr-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Théorème 1 : Résolution d’une équation différentielle linéaire :'),
    jsonb_build_object('page_number', 1, 'passage_number', 2, 'passage',
      '1. Résoudre l’équation homogène associée y'' + a(x)y = 0.'),
    jsonb_build_object('page_number', 2, 'passage_number', 1, 'passage',
      '2. Appliquer la méthode de variation de la constante pour la solution particulière.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1a400000-0000-4000-8000-000000000001';

select public.replace_document_pdf_passages(d.id, o.id, 'corr-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'La photosynthèse transforme l’énergie lumineuse en glucose.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1a400000-0000-4000-8000-000000000002';

select public.replace_document_pdf_passages(d.id, o.id, 'corr-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Théorème confidentiel temporaire quasar.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1a400000-0000-4000-8000-000000000003';

select public.replace_document_pdf_passages(d.id, o.id, 'corr-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Théorème privé nébuleuse appartenant au compte B.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '1a400000-0000-4000-8000-000000000004';

reset role;
insert into course_ai.uploads (
  owner_id, request_id, document_id, mode, state, session_id, expires_at
) values (
  '1a100000-0000-4000-8000-000000000001',
  '1a500000-0000-4000-8000-000000000001',
  '1a400000-0000-4000-8000-000000000003',
  'temporary',
  'ready',
  '1a100000-00ab-4000-8000-000000000001',
  clock_timestamp() + interval '1 hour'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"1a100000-00ab-4000-8000-000000000001","sub":"1a100000-0000-4000-8000-000000000001"}';

-- 1. Neighbor expansion returns prev_same_page and next_page_start for page 1 passage 2.
select results_eq(
  $$select relation, page_number, passage_number
    from public.get_assistant_passage_neighbors(
      jsonb_build_array(jsonb_build_object(
        'document_id', '1a400000-0000-4000-8000-000000000001',
        'page_number', 1,
        'passage_number', 2
      ))
    )
    order by relation$$,
  $$values ('next_page_start'::text, 2, 1), ('prev_same_page'::text, 1, 1)$$,
  'get_assistant_passage_neighbors fetches immediate previous and next-page continuations'
);

-- 2. Neighbor expansion returns next_same_page for page 1 passage 1.
select results_eq(
  $$select relation, page_number, passage_number
    from public.get_assistant_passage_neighbors(
      jsonb_build_array(jsonb_build_object(
        'document_id', '1a400000-0000-4000-8000-000000000001',
        'page_number', 1,
        'passage_number', 1
      ))
    )
    order by relation$$,
  $$values ('next_page_start'::text, 2, 1), ('next_same_page'::text, 1, 2)$$,
  'get_assistant_passage_neighbors returns next_same_page and next_page_start for passage 1'
);

-- 3. Neighbor expansion enforces hard chapter boundary against unlinked owned document.
select is_empty(
  $$select * from public.get_assistant_passage_neighbors(
      jsonb_build_array(jsonb_build_object(
        'document_id', '1a400000-0000-4000-8000-000000000002',
        'page_number', 1,
        'passage_number', 1
      )),
      '1a300000-0000-4000-8000-000000000001'
    )$$,
  'Neighbor lookup enforces hard chapter boundary'
);

-- 4. Neighbor expansion excludes hidden temporary uploads and Account B documents.
select is_empty(
  $$select * from public.get_assistant_passage_neighbors(
      jsonb_build_array(
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000003', 'page_number', 1, 'passage_number', 1),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000004', 'page_number', 1, 'passage_number', 1)
      )
    )$$,
  'Neighbor lookup blocks hidden temporary uploads and other accounts documents'
);

-- 5. Neighbor expansion rejects > 6 anchors.
select is_empty(
  $$select * from public.get_assistant_passage_neighbors(
      jsonb_build_array(
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 1, 'passage_number', 1),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 1, 'passage_number', 2),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 2, 'passage_number', 1),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 2, 'passage_number', 2),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 3, 'passage_number', 1),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 3, 'passage_number', 2),
        jsonb_build_object('document_id', '1a400000-0000-4000-8000-000000000001', 'page_number', 4, 'passage_number', 1)
      )
    )$$,
  'Neighbor lookup fails closed when more than 6 anchors are supplied'
);

-- 6. Corrective passage search recovers accented French passages from unaccented plural/stem queries.
select results_eq(
  $$select page_number, passage_number, lexical_score > 0
    from public.search_assistant_passages_corrective(
      array['theorem', 'equat', 'differentiel'],
      '1a400000-0000-4000-8000-000000000001'
    )
    limit 1$$,
  $$values (1, 1, true)$$,
  'Corrective passage search matches unaccented French stems against accented passages'
);

-- 7. Corrective passage search matches unaccented photosynthese + energie in doc 2.
select results_eq(
  $$select document_id, page_number
    from public.search_assistant_passages_corrective(
      array['photosynthes', 'energi'],
      '1a400000-0000-4000-8000-000000000002'
    )$$,
  $$values ('1a400000-0000-4000-8000-000000000002'::uuid, 1)$$,
  'Corrective passage search recovers unaccented photosynthese and energie'
);

-- 8. Corrective passage search rejects unscoped calls and invalid tsquery operator characters.
select is_empty(
  $$select * from public.search_assistant_passages_corrective(array['theorem'])$$,
  'Corrective passage search fails closed when unscoped'
);
select is_empty(
  $$select * from public.search_assistant_passages_corrective(
      array['theorem:* | !drop', 'ab', 'bad term'],
      '1a400000-0000-4000-8000-000000000001'
    )$$,
  'Corrective passage search ignores non-alphanumeric or <3-char terms safely'
);

-- 9. Corrective passage search enforces hard chapter boundary against unlinked doc 2.
select is_empty(
  $$select * from public.search_assistant_passages_corrective(
      array['photosynthes'],
      '1a400000-0000-4000-8000-000000000002',
      '1a300000-0000-4000-8000-000000000001'
    )$$,
  'Corrective passage search enforces hard chapter boundary'
);

-- 10. Corrective passage search excludes hidden temporary uploads and Account B documents.
select is_empty(
  $$select * from public.search_assistant_passages_corrective(
      array['quasar', 'nebuleus'],
      null, null,
      array['1a400000-0000-4000-8000-000000000003'::uuid, '1a400000-0000-4000-8000-000000000004'::uuid]
    )$$,
  'Corrective passage search blocks hidden temporary uploads and other accounts documents'
);

-- 11. Corrective discovery finds doc 2 from unaccented passage terms without explicit scope.
select results_eq(
  $$select document_id, has_passages
    from public.discover_assistant_documents_corrective(array['photosynthes', 'energi'])$$,
  $$values ('1a400000-0000-4000-8000-000000000002'::uuid, true)$$,
  'Corrective discovery locates owned document from unaccented passage terms'
);

-- 12. Corrective discovery excludes hidden temporary uploads and Account B documents.
select is_empty(
  $$select * from public.discover_assistant_documents_corrective(array['quasar', 'nebuleus'])$$,
  'Corrective discovery excludes hidden temporary uploads and Account B documents'
);

-- 13. Corrective discovery returns empty for out-of-domain terms.
select is_empty(
  $$select * from public.discover_assistant_documents_corrective(array['saturn', 'jupiter'])$$,
  'Corrective discovery returns zero rows for unrelated out-of-domain terms'
);

-- 14. Replaced storage version hides stale passages across both neighbors and corrective search.
reset role;
update storage.objects set version = 'corr-v2'
where bucket_id = 'study-documents'
  and name = '1a100000-0000-4000-8000-000000000001/1a400000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claims = '{"session_id":"1a100000-00ab-4000-8000-000000000001","sub":"1a100000-0000-4000-8000-000000000001"}';
select is_empty(
  $$select * from public.get_assistant_passage_neighbors(
      jsonb_build_array(jsonb_build_object(
        'document_id', '1a400000-0000-4000-8000-000000000001',
        'page_number', 1,
        'passage_number', 1
      ))
    )$$,
  'Replaced storage version hides stale passage neighbors immediately'
);

-- 15. Signed-out session loses access to neighbors, corrective search, and corrective discovery.
reset role;
delete from auth.sessions where id = '1a100000-00ab-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"1a100000-00ab-4000-8000-000000000001","sub":"1a100000-0000-4000-8000-000000000001"}';
select is_empty(
  $$select * from public.discover_assistant_documents_corrective(array['photosynthes', 'energi'])$$,
  'Revoked session cannot execute corrective discovery'
);
select is_empty(
  $$select * from public.search_assistant_passages_corrective(
      array['photosynthes'], '1a400000-0000-4000-8000-000000000002'
    )$$,
  'Revoked session cannot execute corrective passage search'
);

-- 16. Privileges: authenticated only on all 3 new RPCs.
reset role;
select ok(
  not has_function_privilege('anon', 'public.get_assistant_passage_neighbors(jsonb,uuid)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.get_assistant_passage_neighbors(jsonb,uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.get_assistant_passage_neighbors(jsonb,uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.search_assistant_passages_corrective(text[],uuid,uuid,uuid[],integer)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.search_assistant_passages_corrective(text[],uuid,uuid,uuid[],integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.search_assistant_passages_corrective(text[],uuid,uuid,uuid[],integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.discover_assistant_documents_corrective(text[],integer)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.discover_assistant_documents_corrective(text[],integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.discover_assistant_documents_corrective(text[],integer)', 'EXECUTE'),
  'All 3 Slice 3 RPCs are executable only by authenticated callers'
);

select * from finish();
rollback;

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(19);

insert into auth.users (id) values
  ('19100000-0000-4000-8000-000000000001'),
  ('19100000-0000-4000-8000-000000000002');
insert into auth.sessions (id, user_id) values
  ('19100000-00ab-4000-8000-000000000001', '19100000-0000-4000-8000-000000000001'),
  ('19100000-00ab-4000-8000-000000000002', '19100000-0000-4000-8000-000000000002');

insert into public.subjects (id, owner_id, name, color) values
  ('19200000-0000-4000-8000-000000000001', '19100000-0000-4000-8000-000000000001', 'Thermodynamique', '#06b6d4');

insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('19300000-0000-4000-8000-000000000001', '19100000-0000-4000-8000-000000000001',
   '19200000-0000-4000-8000-000000000001', 1, 'Changements d’état');

insert into public.documents (id, owner_id, subject_id, title, file_name, category) values
  ('19400000-0000-4000-8000-000000000001', '19100000-0000-4000-8000-000000000001',
   '19200000-0000-4000-8000-000000000001', 'Cours Vapeur', 'vapeur.pdf', 'course_notes'),
  ('19400000-0000-4000-8000-000000000002', '19100000-0000-4000-8000-000000000001',
   '19200000-0000-4000-8000-000000000001', 'Hors Chapitre', 'hors.pdf', 'course_notes'),
  ('19400000-0000-4000-8000-000000000003', '19100000-0000-4000-8000-000000000001',
   null, 'Temp Upload', 'temp.pdf', 'course_notes'),
  ('19400000-0000-4000-8000-000000000004', '19100000-0000-4000-8000-000000000002',
   null, 'Autre Compte', 'other.pdf', 'course_notes');

insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('19100000-0000-4000-8000-000000000001', '19300000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (bucket_id, name, version, metadata)
select 'study-documents', storage_path, 'hyb-v1', '{"mimetype":"application/pdf"}'
from public.documents
where id in (
  '19400000-0000-4000-8000-000000000001',
  '19400000-0000-4000-8000-000000000002',
  '19400000-0000-4000-8000-000000000003',
  '19400000-0000-4000-8000-000000000004'
);

-- Doc 1 has two passages: p1 (aligned with e1 = [1,0,...]) and p2 (orthogonal e2 = [0,1,0,...]).
select public.replace_document_pdf_passages(d.id, o.id, 'hyb-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'La vaporisation transforme le liquide en gaz.'),
    jsonb_build_object('page_number', 2, 'passage_number', 1, 'passage',
      'La fusion fait passer le solide à l’état liquide.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '19400000-0000-4000-8000-000000000001';

select public.replace_document_pdf_passages(d.id, o.id, 'hyb-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Le joule mesure une énergie thermique.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '19400000-0000-4000-8000-000000000002';

select public.replace_document_pdf_passages(d.id, o.id, 'hyb-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Passage temporaire confidentiel.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '19400000-0000-4000-8000-000000000003';

select public.replace_document_pdf_passages(d.id, o.id, 'hyb-v1',
  jsonb_build_array(
    jsonb_build_object('page_number', 1, 'passage_number', 1, 'passage',
      'Passage secret du compte B.')
  ))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id = '19400000-0000-4000-8000-000000000004';

-- Embeddings: p1 = [1, 0, ...], p2 = [0, 1, 0, ...], doc2 = [0.7, 0.71414284, 0, ...] (cos with e1 = 0.70, below 0.75 cutoff!)
update public.document_pdf_passages
set embedding = ('[1' || repeat(',0', 383) || ']')::extensions.vector(384)
where document_id in ('19400000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-000000000003', '19400000-0000-4000-8000-000000000004')
  and page_number = 1;

update public.document_pdf_passages
set embedding = ('[0,1' || repeat(',0', 382) || ']')::extensions.vector(384)
where document_id = '19400000-0000-4000-8000-000000000001'
  and page_number = 2;

update public.document_pdf_passages
set embedding = ('[0.7,0.71414284' || repeat(',0', 382) || ']')::extensions.vector(384)
where document_id = '19400000-0000-4000-8000-000000000002';

reset role;
insert into course_ai.uploads (
  owner_id, request_id, document_id, mode, state, session_id, expires_at
) values (
  '19100000-0000-4000-8000-000000000001',
  '19500000-0000-4000-8000-000000000001',
  '19400000-0000-4000-8000-000000000003',
  'temporary',
  'ready',
  '19100000-00ab-4000-8000-000000000001',
  clock_timestamp() + interval '1 hour'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"19100000-00ab-4000-8000-000000000001","sub":"19100000-0000-4000-8000-000000000001"}';

-- 1. Unscoped call (all 3 scope params null) returns empty (fail-closed).
select is_empty(
  $$select * from public.search_assistant_passages_scored('"vaporisation"')$$,
  'search_assistant_passages_scored fails closed when no scope is supplied'
);

-- 2. Lexical-only single-document query returns lexical_score > 0 and dense_score null.
select results_eq(
  $$select page_number, lexical_score > 0, dense_score is null, lexical_rank
    from public.search_assistant_passages_scored(
      '"vaporisation"', '19400000-0000-4000-8000-000000000001'
    )$$,
  $$values (1, true, true, 1)$$,
  'Lexical-only query populates lexical_score and lexical_rank with null dense_score'
);

-- 3. Pure semantic paraphrase (0 lexical overlap, cos=1.0) returns dense_score = 1.0 and lexical_score = 0.
select results_eq(
  $$select page_number, lexical_score = 0, round(dense_score::numeric, 3), dense_rank
    from public.search_assistant_passages_scored(
      '"vapeur"', '19400000-0000-4000-8000-000000000001', null, null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  $$values (1, true, 1.000::numeric, 1)$$,
  'Semantic paraphrase returns high dense_score while excluding orthogonal page 2 (dist=1.0 > 0.25)'
);

-- 4. Dual hit (both lexical and dense) populates both lexical_score > 0 and dense_score = 1.0.
select results_eq(
  $$select page_number, lexical_score > 0, round(dense_score::numeric, 3), lexical_rank, dense_rank
    from public.search_assistant_passages_scored(
      '"vaporisation"', '19400000-0000-4000-8000-000000000001', null, null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  $$values (1, true, 1.000::numeric, 1, 1)$$,
  'Dual lexical + dense match returns both scores and ranks on the same row'
);

-- 5. Low-cosine neighbor (cos=0.70, distance=0.30 > 0.25) is excluded by SQL dense cutoff.
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"saturne"', '19400000-0000-4000-8000-000000000002', null, null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  'Out-of-domain dense candidate below 0.75 cosine cutoff is excluded in SQL'
);

-- 6. Tightened discover_assistant_documents rejects semantic candidate below 0.82 cosine (cos=0.70).
select is_empty(
  $$select * from public.discover_assistant_documents(
      '"saturne"', '[1' || repeat(',0', 383) || ']', 6, true,
      array['19400000-0000-4000-8000-000000000002'::uuid]
    )$$,
  'discover_assistant_documents excludes semantic candidates below 0.82 cosine threshold'
);

-- 7. Tightened discover_assistant_documents admits high-confidence semantic-only match (cos=1.0) on ts_rank_cd scale (<= 0.30).
select results_eq(
  $$select document_id, match_score > 0 and match_score <= 0.30 from public.discover_assistant_documents(
      '"ebullition"', '[1' || repeat(',0', 383) || ']', 6, true,
      array['19400000-0000-4000-8000-000000000001'::uuid]
    )$$,
  $$values ('19400000-0000-4000-8000-000000000001'::uuid, true)$$,
  'discover_assistant_documents admits high-confidence semantic candidate with rescaled score on ts_rank_cd scale'
);

-- 7b. Semantic-only candidate with cos=0.825 (below 0.835 floor) does not override an exact lexical doc.
select results_eq(
  $$select document_id from public.discover_assistant_documents(
      '"joule"', '[0.825,0.56513273' || repeat(',0', 382) || ']', 6, true,
      array['19400000-0000-4000-8000-000000000001'::uuid, '19400000-0000-4000-8000-000000000002'::uuid]
    )$$,
  $$values ('19400000-0000-4000-8000-000000000002'::uuid)$$,
  'Borderline semantic-only candidate (cos=0.825) is excluded and cannot overshadow an exact lexical document'
);

-- 8. Chapter scope searches linked doc and enforces hard chapter boundary against unlinked doc 2.
select results_eq(
  $$select document_id, page_number from public.search_assistant_passages_scored(
      '"vapeur"', null, '19300000-0000-4000-8000-000000000001', null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  $$values ('19400000-0000-4000-8000-000000000001'::uuid, 1)$$,
  'Chapter scope returns hybrid match from linked document'
);

-- 9. Hard chapter boundary rejects document 2 when chapter 1 is specified alongside document 2.
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"joule"', '19400000-0000-4000-8000-000000000002', '19300000-0000-4000-8000-000000000001'
    )$$,
  'Chapter scope enforces hard boundary even when an unlinked owned document ID is passed'
);

-- 10. Multi-document p_document_ids scope searches across owned visible docs cleanly.
select is(
  (select count(*) from public.search_assistant_passages_scored(
    '"liquide" OR "joule"', null, null,
    array['19400000-0000-4000-8000-000000000001'::uuid, '19400000-0000-4000-8000-000000000002'::uuid]
  )),
  3::bigint,
  'p_document_ids scope retrieves scored lexical matches across multiple owned documents'
);

-- 11. p_document_ids cardinality > 5 fails closed.
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"vaporisation"', null, null,
      array[
        '19400000-0000-4000-8000-000000000001'::uuid,
        '19400000-0000-4000-8000-000000000002'::uuid,
        '19400000-0000-4000-8000-000000000003'::uuid,
        '19400000-0000-4000-8000-000000000004'::uuid,
        '19400000-0000-4000-8000-000000000005'::uuid,
        '19400000-0000-4000-8000-000000000006'::uuid
      ]
    )$$,
  'p_document_ids exceeding 5 documents returns empty'
);

-- 12. Hidden temporary upload is excluded even when requested by ID with matching embedding.
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"confidentiel"', '19400000-0000-4000-8000-000000000003', null, null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  'Hidden temporary upload is excluded from search_assistant_passages_scored'
);

-- 13. Cross-account isolation blocks Account B document ID even with matching embedding.
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"secret"', '19400000-0000-4000-8000-000000000004', null, null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  'Account A cannot read Account B passages via search_assistant_passages_scored'
);

-- 14. Zero embedding vector raises 22023.
select throws_ok(
  $$select * from public.search_assistant_passages_scored(
      '"vaporisation"', '19400000-0000-4000-8000-000000000001', null, null,
      '[0' || repeat(',0', 383) || ']'
    )$$,
  '22023',
  'Query embedding cannot be zero',
  'Zero query vector is rejected in search_assistant_passages_scored'
);

-- 15. Replaced storage version hides stale passages immediately.
reset role;
update storage.objects set version = 'hyb-v2'
where bucket_id = 'study-documents'
  and name = '19100000-0000-4000-8000-000000000001/19400000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claims = '{"session_id":"19100000-00ab-4000-8000-000000000001","sub":"19100000-0000-4000-8000-000000000001"}';
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"vaporisation"', '19400000-0000-4000-8000-000000000001', null, null,
      '[1' || repeat(',0', 383) || ']'
    )$$,
  'Replaced storage version hides stale passages in scored hybrid search'
);

-- 16. Signed-out session loses scored search access immediately via live_actor().
reset role;
delete from auth.sessions where id = '19100000-00ab-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"19100000-00ab-4000-8000-000000000001","sub":"19100000-0000-4000-8000-000000000001"}';
select is_empty(
  $$select * from public.search_assistant_passages_scored(
      '"joule"', '19400000-0000-4000-8000-000000000002'
    )$$,
  'Revoked session cannot execute scored hybrid search'
);

-- 17. Account B reads only its own document cleanly.
set local request.jwt.claims = '{"session_id":"19100000-00ab-4000-8000-000000000002","sub":"19100000-0000-4000-8000-000000000002"}';
select results_eq(
  $$select document_id, lexical_score > 0 from public.search_assistant_passages_scored(
      '"secret"', '19400000-0000-4000-8000-000000000004'
    )$$,
  $$values ('19400000-0000-4000-8000-000000000004'::uuid, true)$$,
  'Account B retrieves its own scored passages cleanly'
);

-- 18. Privileges: authenticated only.
reset role;
select ok(
  not has_function_privilege('anon', 'public.search_assistant_passages_scored(text,uuid,uuid,uuid[],text,integer)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.search_assistant_passages_scored(text,uuid,uuid,uuid[],text,integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.search_assistant_passages_scored(text,uuid,uuid,uuid[],text,integer)', 'EXECUTE'),
  'search_assistant_passages_scored is executable only by authenticated callers'
);

select * from finish();
rollback;

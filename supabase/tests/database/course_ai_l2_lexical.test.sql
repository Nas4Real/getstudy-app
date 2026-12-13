begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(60);

-- Plural identifier ambiguity must clarify, never fall through or bind singular labels
select is(course_ai.identifier('Compare les exercices 12 et 13'), '?', 'plural exercices with range clarifies');
select is(course_ai.identifier('Théorèmes 3 et 4'), '?', 'plural theoremes clarifies');
select is(course_ai.identifier('Définitions 1.1, 1.2'), '?', 'plural definitions list clarifies');
select is(course_ai.identifier('Chapitres 1 ou 2'), '?', 'plural chapitres alternatives clarify');
select is(course_ai.identifier('Les exercices 12'), '?', 'plural noun with single number clarifies');
select is(course_ai.identifier('Voici les exercices de mécanique'), null, 'plural noun without number stays lexical');

-- Singular exact labels stay strict and unambiguous
select is(course_ai.identifier('Explique-moi l''exercice 12'), 'exercice 12', 'singular exercice 12');
select is(course_ai.identifier('Explique-moi l''exercice 12a'), 'exercice 12a', 'singular exercice 12a');
select is(course_ai.identifier('Où est l''exercice 12.1 ?'), 'exercice 12.1', 'singular exercice 12.1');
select is(course_ai.identifier('Où est l''exercice 12.10 ?'), 'exercice 12.10', 'singular exercice 12.10');
select is(course_ai.identifier('Voir l''exercice n° 12'), 'exercice 12', 'singular exercice with numero sign');

-- Natural French question framing matches canonical passages
select ok(
  course_ai.french_query('Quelle est la formule de la dérivée du produit ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Exercice 12. Calculer la dérivée du produit (u*v)'' = u''*v + u*v''.')),
  'quelle est la formule de matches derivee du produit'
);
select ok(
  course_ai.french_query('Comment calculer l''espérance mathématique ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Formule 2.3. L''espérance mathématique d''une variable aléatoire discrète X.')),
  'comment calculer matches esperance mathematique'
);
select ok(
  course_ai.french_query('C''est quoi un espace vectoriel ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Définition 2.1. Un espace vectoriel sur un corps K.')),
  'c est quoi matches espace vectoriel'
);
select ok(
  course_ai.french_query('Qu''est-ce que la photosynthèse ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Chapitre 4. La photosynthèse transforme la lumière en énergie chimique.')),
  'qu est-ce que matches photosynthese'
);
select ok(
  course_ai.french_query('C’est quoi un espace vectoriel ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Définition 2.1. Un espace vectoriel sur un corps K.')),
  'typographic curly apostrophe c est quoi matches espace vectoriel'
);

-- Adversarial distractors & empty stems must never produce false matches
select ok(
  not (course_ai.french_query('Comment calculer la gravitation lunaire ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Exercice 12.1. La gravitation attire les corps massifs.'))),
  'qualifier lunaire blocks generic gravitation hit'
);
select ok(
  not (course_ai.french_query('Quelle est la formule de la physique quantique ?')
    @@ to_tsvector('pg_catalog.french', extensions.unaccent('Formule 1.2. La loi d''Ohm relie tension, résistance et courant.'))),
  'unrelated topic after quelle est la formule de stays empty'
);
select is(numnode(course_ai.french_query('C''est quoi ?')), 0, 'empty c est quoi produces empty tsquery');
select is(numnode(course_ai.french_query('Quelle est la formule ?')), 0, 'empty quelle est la formule produces empty tsquery');

-- Security & privilege boundaries remain preserved
select ok(
  not has_function_privilege('anon', 'course_ai.french_query(text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'course_ai.french_query(text)', 'EXECUTE'),
  'french_query stays private'
);
select ok(
  not has_function_privilege('anon', 'course_ai.identifier(text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'course_ai.identifier(text)', 'EXECUTE')
    and has_function_privilege('service_role', 'course_ai.identifier(text)', 'EXECUTE'),
  'identifier keeps service_role-only execute grant'
);

-- Experiment E5: multi-label passage indexing & angle-bracket technical token normalization
select is(
  course_ai.passage_identifiers('TD1 : Exercice 1 — Types de données. Exercice 2 : Clés étrangères.'),
  array['exercice 1', 'exercice 2'],
  'multi-exercise TD passage extracts both distinct labels'
);
select is(
  course_ai.passage_identifiers('Exercice 12. Voir aussi Exercice 12a, Exercice 12.1 et Exercice 12.10.'),
  array['exercice 12', 'exercice 12.1', 'exercice 12.10', 'exercice 12a'],
  'passage_identifiers preserves exact decimal and letter suffixes separately'
);
select is(
  course_ai.passage_identifiers('Exercice 3 (DS 2012-2013) : signal périodique.'),
  array['exercice 3'],
  'passage_identifiers handles parenthetical metadata after exercise number'
);
select is(
  course_ai.passage_identifiers('Voir Exercice 12-13 pour la suite.'),
  '{}'::text[],
  'passage_identifiers rejects malformed hyphenated ranges instead of binding 12'
);
select is(
  course_ai.passage_identifiers('Ce paragraphe parle de plusieurs exercices sans numéro.'),
  '{}'::text[],
  'passage_identifiers returns empty array for prose without numbered labels'
);
select ok(
  course_ai.french_query('bibliothèque string.h manipulation chaînes')
    @@ to_tsvector('pg_catalog.french', course_ai.lexical_text('Exercice 7 : bibliothèque standard <string.h> pour la manipulation des chaînes.')),
  'lexical_text preserves <string.h> so FTS matches string.h queries'
);
select ok(
  course_ai.french_query('include <stdio.h> affichage')
    @@ to_tsvector('pg_catalog.french', course_ai.lexical_text('#include<stdio.h> affichage écran')),
  'french_query and lexical_text match angle-bracket <stdio.h> tokens'
);
select ok(
  not (course_ai.french_query('bibliothèque stdlib.h manipulation chaînes')
    @@ to_tsvector('pg_catalog.french', course_ai.lexical_text('Exercice 7 : bibliothèque standard <string.h> pour la manipulation des chaînes.'))),
  'different C header stdlib.h does not false-match <string.h>'
);
select ok(
  not has_function_privilege('anon', 'course_ai.passage_identifiers(text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'course_ai.passage_identifiers(text)', 'EXECUTE')
    and has_function_privilege('service_role', 'course_ai.passage_identifiers(text)', 'EXECUTE'),
  'passage_identifiers keeps service_role-only execute grant'
);
select ok(
  not has_function_privilege('anon', 'course_ai.lexical_text(text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'course_ai.lexical_text(text)', 'EXECUTE')
    and has_function_privilege('service_role', 'course_ai.lexical_text(text)', 'EXECUTE'),
  'lexical_text keeps service_role-only execute grant'
);

-- Experiment E8: compound sheet+item identifiers (TD/TP) & contiguous sheet propagation
select is(course_ai.sheet_identifier('M. Boujelben 1/2 TD N° 2 : Algorithmique Exercice 1'), 'td 2', 'sheet_identifier extracts TD N° 2');
select is(course_ai.sheet_identifier('TD4 : Distributions Exercice 1'), 'td 4', 'sheet_identifier handles no-space TD4');
select is(course_ai.sheet_identifier('TP n°1 : Moyenne de 3 notes'), 'tp 1', 'sheet_identifier extracts TP n°1');
select is(course_ai.sheet_identifier('Plan: TD 1, TD 2 et TD 3'), null, 'sheet_identifier returns null on multi-sheet TOC header');
select is(course_ai.sheet_identifier('TD 1 et 2 : Algorithmique'), null, 'sheet_identifier rejects combined-number TD 1 et 2 header');
select is(course_ai.sheet_identifier('TD 1, TD 2-3 : Suites'), null, 'sheet_identifier rejects header with malformed TD 2-3 range');
select is(course_ai.sheet_identifier('Protocole HTTP2 et serveur ATD4 sans feuille'), null, 'sheet_identifier rejects word-embedded HTTP2/ATD4');

select is(
  course_ai.compute_sheet_labels(array[
    'M. Boujelben 1/2 TD N° 2 : Algo Exercice 1',
    'M. Boujelben 2/2 Exercice 5',
    'Cours : Modélisation relationnelle (02/02/2020)',
    'TD3 : Analyse fréquentielle 02/02/2020 Exercice 1',
    'Suite exercice 2',
    'Chapitre 4 : Réseaux locaux'
  ]),
  array['td 2', 'td 2', null, 'td 3', 'td 3', null],
  'compute_sheet_labels propagates TD across continuations, resets after k/k or Chapitre, and ignores dates like 02/02/2020'
);

select is(course_ai.identifier('Explique le TD 4'), 'td 4', 'single sheet TD 4');
select is(course_ai.identifier('Résume le TD4'), 'td 4', 'single sheet no-space TD4');
select is(course_ai.identifier('Explique le TP n°1'), 'tp 1', 'single sheet TP n°1');
select is(course_ai.identifier('Explique l''exercice 1 du TD 2'), 'td 2 :: exercice 1', 'compound item+sheet resolves canonically');
select is(course_ai.identifier('TD2 exercice 5'), 'td 2 :: exercice 5', 'compound no-space sheet+item resolves canonically');
select is(course_ai.identifier('Compare le TD 1 et le TD 2'), '?', 'two sheets clarify');
select is(course_ai.identifier('Compare les TDs 1 et 2'), '?', 'plural sheets clarify');
select is(course_ai.identifier('Explique les exercices 1 et 2 du TD 2'), '?', 'compound with plural items clarifies');
select is(course_ai.identifier('TD 2 exercice 1 et exercice 2'), '?', 'compound with two items clarifies');
select is(course_ai.identifier('Explique le TD 2-3'), '?', 'malformed hyphenated sheet range clarifies');
select is(course_ai.identifier('Qu''est-ce qu''un TD en HTTP2 ?'), null, 'unnumbered TD and HTTP2 stay lexical');

select ok(
  not has_function_privilege('anon', 'course_ai.sheet_identifier(text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'course_ai.sheet_identifier(text)', 'EXECUTE')
    and has_function_privilege('service_role', 'course_ai.sheet_identifier(text)', 'EXECUTE'),
  'sheet_identifier keeps service_role-only execute grant'
);
select ok(
  not has_function_privilege('anon', 'course_ai.compute_sheet_labels(text[])', 'EXECUTE')
    and not has_function_privilege('authenticated', 'course_ai.compute_sheet_labels(text[])', 'EXECUTE')
    and has_function_privilege('service_role', 'course_ai.compute_sheet_labels(text[])', 'EXECUTE'),
  'compute_sheet_labels keeps service_role-only execute grant'
);

-- End-to-end course_ai_publish + finish_run verification of compound, sheet-only, cross-TD negative, and ambiguous queries
insert into auth.users(id, created_at, raw_app_meta_data)
  values ('73000000-0000-4000-8000-000000000001', now(), '{"getstudy_ai_fixture":true}');
insert into auth.sessions(id, user_id)
  values ('73000000-0000-4000-8000-000000000002', '73000000-0000-4000-8000-000000000001');
insert into public.documents(id, owner_id, title, file_name, category)
  values ('74000000-0000-4000-8000-000000000001', '73000000-0000-4000-8000-000000000001', 'Multi-TD Pack', 'td_pack.pdf', 'course_notes');

set local role service_role;
insert into storage.objects(id, bucket_id, name, version, metadata)
  select id, 'study-documents', storage_path, 'v1', jsonb_build_object('mimetype', 'application/pdf', 'size', octet_length('%PDF-1.4 e8-fixture'::bytea))
  from public.documents where id = '74000000-0000-4000-8000-000000000001';

select course_ai.course_ai_publish(
  '73000000-0000-4000-8000-000000000001',
  '74000000-0000-4000-8000-000000000001',
  '74000000-0000-4000-8000-000000000001',
  'v1',
  encode('%PDF-1.4 e8-fixture'::bytea, 'base64'),
  jsonb_build_object(
    'sha256', encode(sha256('%PDF-1.4 e8-fixture'::bytea), 'hex'),
    'parser', 'test-e8',
    'pages', jsonb_build_array(
      jsonb_build_object('page', 1, 'label', '1', 'quality', 'native', 'text', '1/2 TD N° 2 : Algorithmique. Exercice 1 : trier un tableau.'),
      jsonb_build_object('page', 2, 'label', '2', 'quality', 'native', 'text', '2/2 Exercice 5 : calculer la matrice transposee.'),
      jsonb_build_object('page', 3, 'label', '3', 'quality', 'native', 'text', 'TD3 : Pointeurs. Exercice 1 : echanger deux entiers.'),
      jsonb_build_object('page', 4, 'label', '4', 'quality', 'native', 'text', 'Chapitre 1 : Introduction generale sans exercice.')
    )
  )
) as e8_sid \gset
reset role;

select is(
  (select array_agg(sheet_label order by page) from course_ai.pages where source_id = :'e8_sid'),
  array['td 2', 'td 2', 'td 3', null],
  'course_ai_publish populates course_ai.pages.sheet_label with continuation and k/k + Chapitre resets'
);

set local request.jwt.claims = '{"session_id":"73000000-0000-4000-8000-000000000002","sub":"73000000-0000-4000-8000-000000000001"}';

set local role authenticated;
select public.course_ai_enqueue('75000000-0000-4000-8000-000000000001', '74000000-0000-4000-8000-000000000001', :'e8_sid', 'Explique l''exercice 1 du TD 2')->>'runId' as r_c1 \gset
select public.course_ai_enqueue('75000000-0000-4000-8000-000000000002', '74000000-0000-4000-8000-000000000001', :'e8_sid', 'TD 2 exercice 5')->>'runId' as r_c2 \gset
select public.course_ai_enqueue('75000000-0000-4000-8000-000000000003', '74000000-0000-4000-8000-000000000001', :'e8_sid', 'TD 3 exercice 5')->>'runId' as r_neg \gset
select public.course_ai_enqueue('75000000-0000-4000-8000-000000000004', '74000000-0000-4000-8000-000000000001', :'e8_sid', 'Explique l''exercice 1')->>'runId' as r_amb \gset
select public.course_ai_enqueue('75000000-0000-4000-8000-000000000005', '74000000-0000-4000-8000-000000000001', :'e8_sid', 'Explique le TD 2')->>'runId' as r_sh \gset
select public.course_ai_enqueue('75000000-0000-4000-8000-000000000006', '74000000-0000-4000-8000-000000000001', :'e8_sid', 'Explique le TD 99')->>'runId' as r_miss \gset
reset role;

set local role service_role;
select public.course_ai_finish_run(:'r_c1', (public.course_ai_claim_run(:'r_c1')->>'attempt')::int) as ok1 \gset
select public.course_ai_finish_run(:'r_c2', (public.course_ai_claim_run(:'r_c2')->>'attempt')::int) as ok2 \gset
select public.course_ai_finish_run(:'r_neg', (public.course_ai_claim_run(:'r_neg')->>'attempt')::int) as ok3 \gset
select public.course_ai_finish_run(:'r_amb', (public.course_ai_claim_run(:'r_amb')->>'attempt')::int) as ok4 \gset
select public.course_ai_finish_run(:'r_sh', (public.course_ai_claim_run(:'r_sh')->>'attempt')::int) as ok5 \gset
select public.course_ai_finish_run(:'r_miss', (public.course_ai_claim_run(:'r_miss')->>'attempt')::int) as ok6 \gset
reset role;

select is(
  (select array_agg(p.page order by p.page) from course_ai.runs r join course_ai.passages p on p.id = any(r.hits) where r.id = :'r_c1' and r.outcome = 'excerpts'),
  array[1],
  'finish_run resolves compound exercice 1 du TD 2 uniquely to page 1'
);
select is(
  (select array_agg(p.page order by p.page) from course_ai.runs r join course_ai.passages p on p.id = any(r.hits) where r.id = :'r_c2' and r.outcome = 'excerpts'),
  array[2],
  'finish_run resolves compound TD 2 exercice 5 onto continuation page 2'
);
select is(
  (select outcome from course_ai.runs where id = :'r_neg'),
  'no_evidence',
  'finish_run rejects cross-TD mismatch TD 3 exercice 5 as no_evidence'
);
select is(
  (select outcome from course_ai.runs where id = :'r_amb'),
  'clarify',
  'finish_run still clarifies unqualified exercice 1 spanning TD 2 and TD 3'
);
select is(
  (select array_agg(p.page order by p.page) from course_ai.runs r join course_ai.passages p on p.id = any(r.hits) where r.id = :'r_sh' and r.outcome = 'excerpts'),
  array[1, 2],
  'finish_run resolves sheet-only Explique le TD 2 to all pages of TD 2 only'
);
select is(
  (select outcome from course_ai.runs where id = :'r_miss'),
  'no_evidence',
  'finish_run returns no_evidence for missing sheet TD 99'
);

select * from finish();
rollback;

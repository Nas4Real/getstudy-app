begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(22);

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

select * from finish();
rollback;

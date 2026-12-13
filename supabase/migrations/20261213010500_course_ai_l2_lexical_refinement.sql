-- Karpathy Experiment E3 (L2 lexical/identifier refinement):
-- 1. Catch plural label ambiguity (e.g. "exercices 12 et 13" -> '?') while preserving
--    strict singular exact matches and leaving prose without numbers as lexical search.
-- 2. Strip one bounded leading French instructional/interrogative phrase in french_query
--    while keeping all content words conjunctive so distractors stay rejected.

create or replace function course_ai.identifier(body text) returns text
language sql stable strict set search_path = '' as $$
  with labels as (
    select m[1] as kind, m[2] as plural, rtrim(m[3], '.,:;!?') as token
    from regexp_matches(lower(extensions.unaccent(body)),
      '\m(exercice|theoreme|chapitre|definition|proposition|lemme|figure|formule)(s?)\s+(?:n[°o]\s*)?([0-9][^[:space:])\]]*)','g') m
  )
  select case when count(*)=0 then null
              when lower(extensions.unaccent(body)) ~
                '\m[0-9]+(\.[0-9]+)*[a-z]?([,;]?\s+(et\s+|ou\s+)?[0-9]|\s+[a-z]\M)'
                then '?'
              when count(*)=1 and min(plural) = '' and min(token) ~ '^[0-9]+(\.[0-9]+)*[a-z]?$'
                then min(kind)||' '||min(token)
              else '?' end from labels
$$;

create or replace function course_ai.french_query(body text) returns tsquery
language sql stable strict set search_path = '' as $$
  select plainto_tsquery('pg_catalog.french', regexp_replace(
    extensions.unaccent(body),
    '^\s*(?:(?:peux-tu|pouvez-vous|pourrais-tu|pourriez-vous)\s+)?(?:(?:(?:m[''’]|me\s+|nous\s+)?(?:explique(?:-moi|r|z)?|definis|definir|definissez|donne(?:-moi|r|z)?|rappelle(?:-moi|r|z)?|montre(?:-moi|r|z)?|resumer?|resumez))(?:\s+|\s*[?!.:]*$)|(?:c[''’]est\s+quoi|qu[''’]est-ce\s+qu(?:e(?:\s+|$)|[''’]))(?:\s*|[?!.:]*$)|quel(?:le)?s?\s+(?:est|sont)(?:\s+(?:la\s+definition|la\s+formule|le\s+principe|le\s+role|l[''’]expression)(?:\s+(?:de\s+la|de\s+l[''’]|du|des|d[''’]|de))?)?(?:\s+|\s*[?!.:]*$)|comment\s+(?:calculer|determiner|trouver|demontrer|resoudre|fonctionne(?:nt)?)(?:\s+|\s*[?!.:]*$))',
    '', 'i'))
$$;

revoke all on function course_ai.french_query(text) from public, anon, authenticated;
revoke all on function course_ai.identifier(text) from public, anon, authenticated;
grant execute on function course_ai.identifier(text) to service_role;

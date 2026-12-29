begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(6);

-- Helper base config
-- 1. Baseline ["course_explainer_v1"] remains valid
select is(
  (course_ai.validate_studio_config_json(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), false)->>'valid')::boolean,
  true,
  'Studio config with ["course_explainer_v1"] is valid'
);

-- 2. Adding general_tutor_v1 alongside course_explainer_v1 is valid
select is(
  (course_ai.validate_studio_config_json(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1', 'general_tutor_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), false)->>'valid')::boolean,
  true,
  'Studio config with ["course_explainer_v1", "general_tutor_v1"] is valid'
);

-- 3. general_tutor_v1 alone without course_explainer_v1 is rejected
select is(
  (course_ai.validate_studio_config_json(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('general_tutor_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), false)->>'valid')::boolean,
  false,
  'Studio config with ["general_tutor_v1"] alone is rejected'
);

-- 4. Duplicate built-in skills are rejected
select is(
  (course_ai.validate_studio_config_json(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1', 'course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), false)->>'valid')::boolean,
  false,
  'Studio config with duplicate skills is rejected'
);

-- 5. Unapproved built-in skills are rejected
select is(
  (course_ai.validate_studio_config_json(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1', 'unapproved_skill_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), false)->>'valid')::boolean,
  false,
  'Studio config with unapproved skill is rejected'
);

-- 6. validate_studio_config_json remains non-executable by authenticated / anon / public
select is(
  has_function_privilege('authenticated', 'course_ai.validate_studio_config_json(jsonb, boolean)', 'EXECUTE')
    or has_function_privilege('anon', 'course_ai.validate_studio_config_json(jsonb, boolean)', 'EXECUTE'),
  false,
  'course_ai.validate_studio_config_json remains revoked from anon and authenticated'
);

select * from finish();
rollback;

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

const target = resolveLocalTestTarget();

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseJson(raw) {
  const lines = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') || l.startsWith('['));
  const line = lines.at(-1);
  assert.ok(line, `expected JSON output, got: ${raw}`);
  return JSON.parse(line);
}

test('PR B2b DB Security & Repair Invalidation: SECURITY INVOKER grants, source-backed write-once crop binding, rev1 invalidation guards & rev2 publication', async (t) => {
  const savedControls = JSON.parse(
    psql(`select json_object_agg(control_key, disabled)::text from course_ai.emergency_controls;`),
  );
  psql(`
    update course_ai.emergency_controls
       set disabled = false
     where control_key in ('global_ai_disabled', 'external_inference_disabled');
  `);

  const userId = randomUUID();
  const sessId = randomUUID();
  const docId = randomUUID();
  const objId = randomUUID();
  const objVersion = 'v1-b2b';
  const sourceVersion = `${objId}:${objVersion}`;

  psql(`
    begin;
    insert into auth.users (id, email, created_at, is_anonymous, raw_app_meta_data)
    values ('${userId}'::uuid, 'v83b2b-${userId.slice(0, 8)}@example.test', now(), false, '{}'::jsonb);
    insert into auth.sessions (id, user_id, created_at, updated_at, aal, not_after)
    values ('${sessId}'::uuid, '${userId}'::uuid, now(), now(), 'aal1'::auth.aal_level, now() + interval '2 hours');
    insert into public.profiles (id, time_zone) values ('${userId}'::uuid, 'Africa/Tunis') on conflict (id) do nothing;
    insert into public.documents (id, owner_id, title, file_name, category)
    values ('${docId}'::uuid, '${userId}'::uuid, 'Bac Physique Optique', 'bac-physique.pdf', 'course_notes');
    set local role service_role;
    insert into storage.objects (id, bucket_id, name, owner, version, metadata)
    values ('${objId}'::uuid, 'study-documents', '${userId}/${docId}', '${userId}'::uuid, '${objVersion}', '{"size":2048,"mimetype":"application/pdf"}'::jsonb);
    commit;
  `);

  t.after(() => {
    psql(`
      begin;
      set local storage.allow_delete_query = 'true';
      delete from course_ai.v83_workflow_outbox where owner_id = '${userId}'::uuid;
      delete from storage.objects where bucket_id = 'study-documents' and name like '${userId}/%';
      delete from public.documents where owner_id = '${userId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      commit;
    `);
    for (const [key, disabled] of Object.entries(savedControls)) {
      psql(`update course_ai.emergency_controls set disabled = ${disabled ? 'true' : 'false'} where control_key = '${key}';`);
    }
  });

  // 1. Privilege & SECURITY INVOKER check
  const grants = JSON.parse(
    psql(`
      select json_build_object(
        'auth_inv', has_function_privilege('authenticated', 'public.course_ai_v83_invalidate_answer_revision(uuid,uuid,uuid,text)', 'EXECUTE'),
        'svc_inv', has_function_privilege('service_role', 'public.course_ai_v83_invalidate_answer_revision(uuid,uuid,uuid,text)', 'EXECUTE'),
        'auth_crop', has_function_privilege('authenticated', 'public.course_ai_v83_set_manifest_crop_digests(uuid,uuid,jsonb)', 'EXECUTE'),
        'svc_crop', has_function_privilege('service_role', 'public.course_ai_v83_set_manifest_crop_digests(uuid,uuid,jsonb)', 'EXECUTE'),
        'definer_count', (
          select count(*) from pg_proc p
          where p.pronamespace = 'public'::regnamespace
            and p.proname like 'course_ai_%'
            and (p.prosecdef or has_function_privilege('anon', p.oid, 'EXECUTE'))
        )
      )::text;
    `),
  );
  assert.equal(grants.auth_inv, false);
  assert.equal(grants.svc_inv, true);
  assert.equal(grants.auth_crop, false);
  assert.equal(grants.svc_crop, true);
  assert.equal(grants.definer_count, 0);

  const dCrop1 = sha256('crop-png-1');
  const dCrop2 = sha256('crop-png-2');

  // 2. Run WITHOUT source_documents MUST reject non-empty crop digests (`source_not_authorized`)
  //    AND run with max_repairs = 0 MUST reject revision invalidation (`repairs_not_enabled`)!
  const noSrcRun = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_create_or_recover_run(
        '${userId}'::uuid, 'conv-b2b-nosrc', 'local', 'idem-b2b-nosrc-1', '${sha256('p-nosrc')}',
        'Sans source.', '${sha256('q-nosrc')}', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        'rep1', 'assump1', '0', '0', '0', '0', 0, 1, 180
      )::text;
      commit;
    `),
  );
  const cropNoSrc = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_set_manifest_crop_digests(
        '${noSrcRun.runId}'::uuid, '${userId}'::uuid, '["${dCrop1}"]'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(cropNoSrc.ok, false);
  assert.equal(cropNoSrc.error, 'source_not_authorized');

  const noSrcRev1 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_save_answer_revision(
        '${noSrcRun.runId}'::uuid, '${userId}'::uuid, 1, 'ep-solver', 'qwen3', '${sha256('ans-nosrc')}',
        '[{"blockId":"b1","type":"text_block","provenance":"derived","content":"draft"}]'::jsonb,
        '{"b1":"${sha256('b-nosrc')}"}'::jsonb, 'settled'
      )::text;
      commit;
    `),
  );
  const invDisabled = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_invalidate_answer_revision(
        '${noSrcRun.runId}'::uuid, '${userId}'::uuid, '${noSrcRev1.revisionId}'::uuid, 'try'
      )::text;
      commit;
    `),
  );
  assert.equal(invDisabled.invalidated, false);
  assert.equal(invDisabled.error, 'repairs_not_enabled');

  // 3. Create source-backed run with max_repairs = 1 -> valid write-once crop binding + conflicting rebind rejected
  const srcJson = JSON.stringify([{ documentId: docId, sourceVersion }]);
  const created = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_create_or_recover_run(
        '${userId}'::uuid, 'conv-b2b-1', 'local', 'idem-b2b-repair-1', '${sha256('p-b2b')}',
        'Étudier f(x) = ln(x-1)/(x-2).', '${sha256('q-b2b')}', '${srcJson}'::jsonb, '[]'::jsonb, '[]'::jsonb,
        'rep1', 'assump1', '0', '0', '0', '0', 1, 1, 180
      )::text;
      commit;
    `),
  );
  assert.ok(created.runId);

  const badCrop = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_set_manifest_crop_digests(
        '${created.runId}'::uuid, '${userId}'::uuid, '["not-a-sha256"]'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(badCrop.ok, false);
  assert.equal(badCrop.error, 'invalid_request');

  const okCrop = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_set_manifest_crop_digests(
        '${created.runId}'::uuid, '${userId}'::uuid, '["${dCrop1}","${dCrop1}"]'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(okCrop.ok, true);
  assert.equal(okCrop.count, 1);

  const conflictCrop = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_set_manifest_crop_digests(
        '${created.runId}'::uuid, '${userId}'::uuid, '["${dCrop2}"]'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(conflictCrop.ok, false);
  assert.equal(conflictCrop.error, 'crops_already_bound');

  // 4. Save rev1 (transitions state to 'checking') -> crop mutation rejected (`run_not_queued`) -> invalidate rev1 -> rev1 publish FAILS!
  const rev1 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_save_answer_revision(
        '${created.runId}'::uuid, '${userId}'::uuid, 1, 'ep-solver', 'qwen3', '${sha256('ans1')}',
        '[{"blockId":"b1","type":"text_block","provenance":"derived","content":"rev1"}]'::jsonb,
        '{"b1":"${sha256('b1')}"}'::jsonb, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(rev1.ok, true);

  const cropMidRun = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_set_manifest_crop_digests(
        '${created.runId}'::uuid, '${userId}'::uuid, '["${dCrop1}"]'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(cropMidRun.ok, false);
  assert.equal(cropMidRun.error, 'run_not_queued');

  const inv1 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_invalidate_answer_revision(
        '${created.runId}'::uuid, '${userId}'::uuid, '${rev1.revisionId}'::uuid, 'superseded_by_repair'
      )::text;
      commit;
    `),
  );
  assert.equal(inv1.invalidated, true);

  const pubRev1Blocked = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_publish_run(
        '${created.runId}'::uuid, '${userId}'::uuid, '${rev1.revisionId}'::uuid, 'independently_checked', 1, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(pubRev1Blocked.published, false);
  assert.equal(pubRev1Blocked.reason, 'revision_invalid_or_missing');

  // 5. Save rev2 -> invalidating rev2 MUST be rejected (`only_revision_1_invalidatable`) -> publish rev2 SUCCEEDS!
  const rev2 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_save_answer_revision(
        '${created.runId}'::uuid, '${userId}'::uuid, 2, 'ep-solver', 'qwen3', '${sha256('ans2')}',
        '[{"blockId":"b1","type":"text_block","provenance":"derived","content":"rev2 fixed"}]'::jsonb,
        '{"b1":"${sha256('b1-v2')}"}'::jsonb, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(rev2.ok, true);

  const invRev2Denied = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_invalidate_answer_revision(
        '${created.runId}'::uuid, '${userId}'::uuid, '${rev2.revisionId}'::uuid, 'cannot_loop'
      )::text;
      commit;
    `),
  );
  assert.equal(invRev2Denied.invalidated, false);
  assert.equal(invRev2Denied.error, 'only_revision_1_invalidatable');

  const pubRev2 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_publish_run(
        '${created.runId}'::uuid, '${userId}'::uuid, '${rev2.revisionId}'::uuid, 'independently_checked', 1, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(pubRev2.published, true);
  assert.equal(pubRev2.publishedRevisionId, rev2.revisionId);

  const invPublished = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_invalidate_answer_revision(
        '${created.runId}'::uuid, '${userId}'::uuid, '${rev2.revisionId}'::uuid, 'late'
      )::text;
      commit;
    `),
  );
  assert.equal(invPublished.invalidated, false);
  assert.equal(invPublished.error, 'cannot_invalidate_published_revision');
});

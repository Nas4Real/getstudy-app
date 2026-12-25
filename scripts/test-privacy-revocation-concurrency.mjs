import assert from 'node:assert/strict';
import test from 'node:test';
import { execTargetPsqlAsync, execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

const target = resolveLocalTestTarget();

const USER_RACE = '7e100000-0000-4000-8000-000000000001';
const SESS_RACE = '7e100000-0000-4000-8000-000000000002';

function claimsSql(userId, sessionId) {
  return `set local role authenticated; set local request.jwt.claims = '${JSON.stringify({
    sub: userId,
    session_id: sessionId,
    is_anonymous: false,
  })}';`;
}

function cleanupUsers(ids) {
  const list = ids.map((id) => `'${id}'`).join(', ');
  execTargetPsqlSync(target, {
    command: `delete from auth.users where id in (${list});`,
  });
}

test('Fault #3: concurrent disable_ai_memory_privacy blocks save_ai_tutor_preferences on lock 551 with fresh post-lock snapshot', async () => {
  cleanupUsers([USER_RACE]);
  try {
    execTargetPsqlSync(target, {
      input: `
        insert into auth.users (id, created_at, is_anonymous) values ('${USER_RACE}', now(), false);
        insert into auth.sessions (id, user_id, not_after) values ('${SESS_RACE}', '${USER_RACE}', now() + interval '1 hour');
        insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
        values ('${USER_RACE}', 0, true, clock_timestamp())
        on conflict (owner_id) do update set privacy_epoch = 0, memory_enabled = true;
      `,
    });

    const tx1 = execTargetPsqlAsync(
      target,
      `
      begin;
      ${claimsSql(USER_RACE, SESS_RACE)}
      select public.disable_ai_memory_privacy();
      select pg_sleep(0.6);
      commit;
      `,
    );

    await new Promise((r) => setTimeout(r, 150));

    const startedAt = Date.now();
    const tx2Out = await execTargetPsqlAsync(
      target,
      `
      begin;
      ${claimsSql(USER_RACE, SESS_RACE)}
      select public.save_ai_tutor_preferences('en', 'detailed', true, 'Race goal', 'Race notes')::text;
      commit;
      `,
    );
    const elapsedMs = Date.now() - startedAt;
    await tx1;

    const jsonLine = tx2Out.split(/\r?\n/).find((line) => line.startsWith('{'));
    assert.ok(jsonLine, `expected JSON output from save_ai_tutor_preferences, got: ${tx2Out}`);
    const res = JSON.parse(jsonLine);

    assert.equal(
      res.error,
      'memory_disabled',
      `concurrent save_ai_tutor_preferences must observe post-lock memory_disabled (got ${jsonLine})`,
    );
    assert.ok(
      elapsedMs >= 300,
      `save_ai_tutor_preferences must serialize behind lock 551 (elapsed ${elapsedMs}ms)`,
    );

    const remainingRows = Number(
      execTargetPsqlSync(target, {
        command: `select count(*)::int from public.ai_tutor_preferences where owner_id = '${USER_RACE}';`,
      }).trim(),
    );
    assert.equal(remainingRows, 0, 'zero rows may be resurrected in public.ai_tutor_preferences');
  } finally {
    cleanupUsers([USER_RACE]);
  }
});

test('Fault #3b: clear + re-enable memory rejects stale epoch auto-detection and direct DML even with GUC set', async () => {
  cleanupUsers([USER_RACE]);
  try {
    execTargetPsqlSync(target, {
      input: `
        insert into auth.users (id, created_at, is_anonymous) values ('${USER_RACE}', now(), false);
        insert into auth.sessions (id, user_id, not_after) values ('${SESS_RACE}', '${USER_RACE}', now() + interval '1 hour');
        insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
        values ('${USER_RACE}', 10, true, clock_timestamp())
        on conflict (owner_id) do update set privacy_epoch = 10, memory_enabled = true;
      `,
    });

    const epochAfterReenable = Number(
      (
        await execTargetPsqlAsync(
          target,
          `
          begin;
          ${claimsSql(USER_RACE, SESS_RACE)}
          select public.clear_ai_tutor_preferences();
          select (public.set_student_memory_enabled(true)->>'privacyEpoch')::bigint;
          commit;
          `,
        )
      )
        .split(/\r?\n/)
        .pop(),
    );
    assert.ok(epochAfterReenable >= 12, `expected epoch >= 12, got ${epochAfterReenable}`);

    const staleRes = JSON.parse(
      (
        await execTargetPsqlAsync(
          target,
          `
          begin;
          ${claimsSql(USER_RACE, SESS_RACE)}
          select public.apply_detected_student_context('prepa', '2MP1', 'chat', 0.9, 10, 'chat:stale-10')::text;
          commit;
          `,
        )
      )
        .split(/\r?\n/)
        .find((line) => line.startsWith('{')),
    );
    assert.equal(staleRes.applied, false);
    assert.equal(staleRes.skipped, 'privacy_epoch_mismatch');

    await assert.rejects(
      execTargetPsqlAsync(
        target,
        `
        begin;
        ${claimsSql(USER_RACE, SESS_RACE)}
        select set_config('course_ai.allow_provenance_write', '1', true);
        insert into public.ai_tutor_preferences (language, depth, course_first) values ('en', 'detailed', true);
        commit;
        `,
      ),
      /permission denied|42501/i,
    );
  } finally {
    cleanupUsers([USER_RACE]);
  }
});

test('Fault #4: concurrent DELETE FROM auth.users with ALL 10 memory mutation RPCs (with pre-seeded owner_privacy_state) produces zero 40P01 deadlocks, zero 23503 FK errors, and zero orphan rows', async () => {
  const cases = [
    {
      name: 'save_ai_tutor_preferences',
      sql: () => `select public.save_ai_tutor_preferences('en', 'concise', true, 'Goal', 'Notes');`,
    },
    {
      name: 'save_ai_tutor_profile_v2',
      sql: () => `select public.save_ai_tutor_profile_v2('master', 'guided_hints', array['show_all_steps'], true, false);`,
    },
    {
      name: 'apply_detected_student_context',
      sql: () => `select public.apply_detected_student_context('prepa', '2MP1', 'chat', 0.9, 2, 'chat:del-race');`,
    },
    {
      name: 'clear_ai_tutor_preferences',
      sql: () => `select public.clear_ai_tutor_preferences();`,
    },
    {
      name: 'disable_ai_memory_privacy',
      sql: () => `select public.disable_ai_memory_privacy();`,
    },
    {
      name: 'set_student_memory_enabled',
      sql: () => `select public.set_student_memory_enabled(true);`,
    },
    {
      name: 'save_student_scoped_memory',
      sql: () => `select public.save_student_scoped_memory('topic:race', 'Working on proofs', null, null);`,
    },
    {
      name: 'save_auto_detected_scoped_memory',
      sql: () => `select public.save_auto_detected_scoped_memory('weak:series', 'Needs Fourier practice', null, null, 2, 'chat:auto-race');`,
    },
    {
      name: 'write_scoped_ai_preference',
      sql: () => `select public.write_scoped_ai_preference('ev-del-race', 'style', 'concise', 2, 2, 'src-del-race', true);`,
    },
    {
      name: 'revoke_ai_preference_key',
      sql: () => `select public.revoke_ai_preference_key('existing_pref', 'src-existing');`,
    },
  ];

  const userIds = [];
  try {
    for (let i = 0; i < cases.length; i++) {
      const hex = String(i + 1).padStart(2, '0');
      const uid = `7e200000-0000-4000-8000-0000000000${hex}`;
      const sid = `7e200000-0000-4000-8000-0000000001${hex}`;
      userIds.push(uid);

      // Seed existing owner_privacy_state + ai_tutor_preferences + scoped_preferences BEFORE the race
      // so the RPC exercises the UPDATE path on owner_privacy_state + child INSERTs concurrently with DELETE FROM auth.users.
      execTargetPsqlSync(target, {
        input: `
          delete from auth.users where id = '${uid}';
          insert into auth.users (id, created_at, is_anonymous) values ('${uid}', now(), false);
          insert into auth.sessions (id, user_id, not_after) values ('${sid}', '${uid}', now() + interval '1 hour');
          insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
          values ('${uid}', 2, true, clock_timestamp());
          insert into public.ai_tutor_preferences (
            owner_id, language, depth, course_first, academic_level, academic_level_source, detected_source_key_hash
          ) values (
            '${uid}', 'fr', 'standard', true, 'prepa', 'auto_detected', course_ai.privacy_key_hash('doc:cascade-${hex}')
          );
          insert into course_ai.scoped_preferences (
            owner_id, event_key_hash, payload_digest, pref_key, pref_value, source_key_hash, seq, privacy_epoch, explicit_consent
          ) values (
            '${uid}', course_ai.privacy_key_hash('ev-seed-${hex}'), course_ai.privacy_key_hash('dig-${hex}'),
            'existing_pref', 'existing_val', course_ai.privacy_key_hash('src-seed-${hex}'), 1, 2, true
          );
        `,
      });

      // Deterministic interleaving: hold auth.users FOR UPDATE briefly before deleting while RPC waits on FOR KEY SHARE,
      // proving ZERO AB-BA deadlocks (40P01) and ZERO unhandled 23503 FK violations.
      const deleteTx = execTargetPsqlAsync(
        target,
        `
        begin;
        select 1 from auth.users where id = '${uid}' for update;
        select pg_sleep(0.08);
        delete from auth.users where id = '${uid}';
        commit;
        `,
      );

      // Start RPC 25ms later so it is guaranteed to collide with the active DELETE transaction on auth.users.
      await new Promise((r) => setTimeout(r, 25));

      const mutateTx = execTargetPsqlAsync(
        target,
        `
        begin;
        ${claimsSql(uid, sid)}
        ${cases[i].sql()}
        commit;
        `,
      );

      // NEITHER transaction may fail with 40P01 deadlock or 23503 FK violation!
      await Promise.all([deleteTx, mutateTx]);

      const orphans = execTargetPsqlSync(target, {
        command: `
          select (
            (select count(*) from public.ai_tutor_preferences where owner_id = '${uid}') +
            (select count(*) from course_ai.owner_privacy_state where owner_id = '${uid}') +
            (select count(*) from course_ai.scoped_preferences where owner_id = '${uid}') +
            (select count(*) from course_ai.revoked_memory_sources where owner_id = '${uid}') +
            (select count(*) from course_ai.revoked_memory_events where owner_id = '${uid}') +
            (select count(*) from course_ai.revoked_preference_keys where owner_id = '${uid}')
          )::int;
        `,
      }).trim();
      assert.equal(
        Number(orphans),
        0,
        `case ${cases[i].name}: expected 0 orphan privacy rows after deleting user ${uid}, got ${orphans}`,
      );
    }
  } finally {
    if (userIds.length > 0) cleanupUsers(userIds);
  }
});

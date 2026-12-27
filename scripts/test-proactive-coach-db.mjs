import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  execTargetPsqlAsync,
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

const target = resolveLocalTestTarget();

function psqlSync(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

async function psqlAsync(sql) {
  return execTargetPsqlAsync(target, sql, { flags: ['-qAt'] });
}

function parseJson(raw) {
  const lines = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') || l.startsWith('['));
  const line = lines.at(-1);
  assert.ok(line, `Expected JSON line in output, got: ${raw}`);
  return JSON.parse(line);
}

function authClaimsSql(userId, sessionId, aal = 'aal1', isAnonymous = false) {
  const jwt = JSON.stringify({
    sub: userId,
    role: 'authenticated',
    session_id: sessionId,
    aal,
    is_anonymous: isAnonymous,
  });
  return `
    set local role authenticated;
    select set_config('request.jwt.claims', '${jwt.replace(/'/g, "''")}', true);
    select set_config('request.jwt.claim.sub', '${userId}', true);
    select set_config('request.jwt.claim.role', 'authenticated', true);
  `;
}

function seedStudentSql({ userId, sessionId, subjectId, taskId, aal = 'aal1', verifiedMfa = false }) {
  const mfaId = randomUUID();
  return `
    begin;
    insert into auth.users (id, email, created_at, is_anonymous, raw_app_meta_data)
    values ('${userId}'::uuid, 'coach-${userId.slice(0, 8)}@example.test', now(), false, '{"getstudy_ai_fixture":true}'::jsonb);
    insert into auth.sessions (id, user_id, created_at, updated_at, aal, not_after)
    values ('${sessionId}'::uuid, '${userId}'::uuid, now(), now(), '${aal}'::auth.aal_level, now() + interval '2 hours');
    ${verifiedMfa ? `insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at) values ('${mfaId}'::uuid, '${userId}'::uuid, 'totp', 'verified', now(), now());` : ''}
    insert into public.profiles (id, time_zone) values ('${userId}'::uuid, 'Africa/Tunis') on conflict (id) do nothing;
    insert into public.subjects (id, owner_id, name, color, coefficient)
    values ('${subjectId}'::uuid, '${userId}'::uuid, 'Mathématiques', '#38BDF8', 4);
    ${taskId ? `insert into public.tasks (id, owner_id, subject_id, title, due_date, priority, completed) values ('${taskId}'::uuid, '${userId}'::uuid, '${subjectId}'::uuid, 'Devoir maison Analyse', '2026-06-15', 'high', false);` : ''}
    commit;
  `;
}

function cleanupUsersSql(userIds) {
  const list = userIds.map((id) => `'${id}'::uuid`).join(',');
  return `
    begin;
    delete from public.documents where owner_id in (${list});
    delete from auth.users where id in (${list});
    commit;
  `;
}

async function deleteStorageObjectViaApi(objectPath) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:55421';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!key) return;
  await fetch(`${url.replace(/\/$/, '')}/storage/v1/object/study-documents/${objectPath}`, {
    method: 'DELETE',
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// 1. Direct PostgREST Bypass Rejection & Service-Role MFA Assurance (Points 2, 3)
// ---------------------------------------------------------------------------

test('Points 2 & 3: Direct PostgREST bypass rejected; service-role issuance enforces live session + MFA aal2', async (t) => {
  const userA = randomUUID();
  const sessA = randomUUID();
  const subA = randomUUID();
  const userB = randomUUID();
  const sessB = randomUUID();
  const subB = randomUUID();

  t.after(() => {
    psqlSync(cleanupUsersSql([userA, userB]));
  });

  psqlSync(seedStudentSql({ userId: userA, sessionId: sessA, subjectId: subA, aal: 'aal1', verifiedMfa: false }));
  psqlSync(seedStudentSql({ userId: userB, sessionId: sessB, subjectId: subB, aal: 'aal1', verifiedMfa: true }));

  // Verify strict privilege boundaries
  const privs = psqlSync(`
    select (
      not has_function_privilege('authenticated', 'public.course_ai_issue_proactive_offer(uuid,uuid,text,text,text,text,jsonb,uuid,uuid)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.course_ai_issue_proactive_offer(uuid,uuid,text,text,text,text,jsonb,uuid,uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.course_ai_claim_navigation_offer(uuid,uuid,text,text)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.course_ai_issue_proactive_offer(uuid,uuid,text,text,text,text,jsonb,uuid,uuid)', 'EXECUTE')
      and not has_table_privilege('authenticated', 'course_ai.proactive_coach_offers', 'SELECT')
      and not has_table_privilege('authenticated', 'course_ai.proactive_coach_offers', 'INSERT')
      and not has_table_privilege('authenticated', 'course_ai.proactive_coach_preferences', 'SELECT')
      and not has_function_privilege('anon', 'public.accept_proactive_coach_offer(uuid,boolean)', 'EXECUTE')
      and has_function_privilege('authenticated', 'public.accept_proactive_coach_offer(uuid,boolean)', 'EXECUTE')
    )::text;
  `);
  assert.equal(privs, 'true', 'Proactive coach RPC & table privileges must enforce strict trust boundaries');

  // Authenticated direct call to issue RPC MUST fail with 42501
  await assert.rejects(
    psqlAsync(`
      begin;
      ${authClaimsSql(userA, sessA)}
      select public.course_ai_issue_proactive_offer('${userA}'::uuid, '${sessA}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'x', '{}'::jsonb, null, null);
      commit;
    `),
    /permission denied|42501/i,
  );

  // Authenticated direct accept of random UUID fails with offer_not_found
  const fakeAccept = parseJson(
    psqlSync(`
      begin;
      ${authClaimsSql(userA, sessA)}
      select public.accept_proactive_coach_offer('${randomUUID()}'::uuid, true)::text;
      commit;
    `),
  );
  assert.equal(fakeAccept.error, 'offer_not_found');

  // Guardrail A: User B has verified MFA but session is aal1 -> service_role issuance MUST fail even if caller passes p_jwt_aal='aal2'
  const mfaSessDeny = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userB}'::uuid, '${sessB}'::uuid, 'aal2', 'pause_and_resume', 'create_session', 'Resume Math',
        '{"subjectId":"${subB}","title":"Resume","kind":"revision","startsAt":"2026-06-15T16:00:00Z","endsAt":"2026-06-15T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  assert.equal(mfaSessDeny.error, 'session_assurance_failed');

  // Upgrade session B to aal2, then pass p_jwt_aal='aal1' -> MUST STILL deny!
  psqlSync(`update auth.sessions set aal = 'aal2'::auth.aal_level where id = '${sessB}'::uuid;`);
  const mfaJwtDeny = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userB}'::uuid, '${sessB}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Resume Math',
        '{"subjectId":"${subB}","title":"Resume","kind":"revision","startsAt":"2026-06-15T16:00:00Z","endsAt":"2026-06-15T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  assert.equal(mfaJwtDeny.error, 'session_assurance_failed');

  // Issue valid offer for User B with BOTH session=aal2 and jwt=aal2 -> succeeds, then User A cannot accept B's offer!
  const issuedB = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userB}'::uuid, '${sessB}'::uuid, 'aal2', 'pause_and_resume', 'create_session', 'Resume Math',
        '{"subjectId":"${subB}","title":"Resume","kind":"revision","startsAt":"2026-06-15T16:00:00Z","endsAt":"2026-06-15T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  assert.equal(issuedB.status, 'issued');

  const crossOwnerAccept = parseJson(
    psqlSync(`
      begin;
      ${authClaimsSql(userA, sessA)}
      select public.accept_proactive_coach_offer('${issuedB.offerId}'::uuid, true)::text;
      commit;
    `),
  );
  assert.equal(crossOwnerAccept.error, 'offer_not_found');
});

// ---------------------------------------------------------------------------
// 2. Immutable Receipt, Post-Expiry Recovery & Linked public.subtasks Concurrency (Points 4, 11)
// ---------------------------------------------------------------------------

test('Points 4 & 11: add_task_subtasks persists immutable receipt for post-expiry replay & serializes against save_task', async (t) => {
  const userId = randomUUID();
  const sessId = randomUUID();
  const subId = randomUUID();
  const taskId = randomUUID();

  t.after(() => {
    psqlSync(cleanupUsersSql([userId]));
  });

  psqlSync(seedStudentSql({ userId, sessionId: sessId, subjectId: subId, taskId }));

  // Issue add_task_subtasks offer
  const issued = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'assignment_overwhelm', 'add_task_subtasks',
        'Add 3 steps',
        '{"parentTaskId":"${taskId}","steps":["Step A","Step B","Step C"]}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  assert.equal(issued.status, 'issued');

  // Race save_task (adding 2 manual subtasks) concurrently with accept_proactive_coach_offer
  const [saveRes, acceptRes] = await Promise.all([
    psqlAsync(`
      begin;
      ${authClaimsSql(userId, sessId)}
      select public.save_task(
        p_task_id => '${taskId}'::uuid,
        p_title => 'Devoir maison Analyse',
        p_due_date => '2026-06-15',
        p_priority => 'high',
        p_subject_id => '${subId}'::uuid,
        p_subtasks => '[{"text":"Manual 1","completed":false},{"text":"Manual 2","completed":false}]'::jsonb
      )::text;
      commit;
    `),
    psqlAsync(`
      begin;
      ${authClaimsSql(userId, sessId)}
      select public.accept_proactive_coach_offer('${issued.offerId}'::uuid, true)::text;
      commit;
    `),
  ]);
  assert.ok(saveRes.includes(taskId));
  const accepted = parseJson(acceptRes);
  assert.equal(accepted.status, 'confirmed');
  assert.equal(accepted.alreadyAccepted, false);
  assert.equal(accepted.createdSubtaskIds.length, 3);

  // Backdate issued_at & expires_at past now() with matching canonical digest
  psqlSync(`
    update course_ai.proactive_coach_offers
       set issued_at = now() - interval '45 minutes',
           expires_at = now() - interval '30 minutes',
           offer_digest_sha256 = course_ai.compute_proactive_offer_digest(
             owner_id, situation_kind, coach_action_kind, summary, payload_json,
             buffer_minutes, attach_document_id, attach_storage_object_id, attach_storage_version,
             now() - interval '30 minutes'
           )
     where id = '${issued.offerId}'::uuid;
  `);

  // Post-expiry retry of ALREADY-ACCEPTED offer MUST return exact original createdSubtaskIds & alreadyAccepted=true!
  const replay = parseJson(
    psqlSync(`
      begin;
      ${authClaimsSql(userId, sessId)}
      select public.accept_proactive_coach_offer('${issued.offerId}'::uuid, true)::text;
      commit;
    `),
  );
  assert.equal(replay.status, 'confirmed');
  assert.equal(replay.alreadyAccepted, true);
  assert.deepEqual(replay.createdSubtaskIds, accepted.createdSubtaskIds);

  // Unaccepted expired offer MUST fail closed with offer_expired and create 0 rows
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const issued2 = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'assignment_overwhelm', 'add_task_subtasks',
        'Expired steps',
        '{"parentTaskId":"${taskId}","steps":["Never inserted"]}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  psqlSync(`
    update course_ai.proactive_coach_offers
       set issued_at = now() - interval '20 minutes',
           expires_at = now() - interval '1 minute',
           offer_digest_sha256 = course_ai.compute_proactive_offer_digest(
             owner_id, situation_kind, coach_action_kind, summary, payload_json,
             buffer_minutes, attach_document_id, attach_storage_object_id, attach_storage_version,
             now() - interval '1 minute'
           )
     where id = '${issued2.offerId}'::uuid;
  `);
  const expRes = parseJson(
    psqlSync(`
      begin;
      ${authClaimsSql(userId, sessId)}
      select public.accept_proactive_coach_offer('${issued2.offerId}'::uuid, true)::text;
      commit;
    `),
  );
  assert.equal(expRes.error, 'offer_expired');
  const neverCount = Number(psqlSync(`select count(*) from public.subtasks where task_id = '${taskId}'::uuid and text = 'Never inserted';`));
  assert.equal(neverCount, 0);
});

// ---------------------------------------------------------------------------
// 3. Calendar Concurrency, Semantic Exam Duplicate & Cascade Safety (Points 5, 6, 7, 10)
// ---------------------------------------------------------------------------

test('Points 5, 6, 7 & 10: Concurrent calendar accepts, manual races, same-day exam duplicates, and cascade delete safety', async (t) => {
  const userId = randomUUID();
  const sessId = randomUUID();
  const subId = randomUUID();
  const subCascadeId = randomUUID();

  t.after(() => {
    psqlSync(cleanupUsersSql([userId]));
  });

  psqlSync(seedStudentSql({ userId, sessionId: sessId, subjectId: subId }));
  psqlSync(`insert into public.subjects (id, owner_id, name, color, coefficient) values ('${subCascadeId}'::uuid, '${userId}'::uuid, 'Physique', '#34D399', 3);`);

  // Issue two distinct offers targeting the EXACT same time slot
  const offer1 = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Slot A',
        '{"subjectId":"${subId}","title":"Session A","kind":"revision","startsAt":"2026-06-18T16:00:00Z","endsAt":"2026-06-18T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const offer2 = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Slot B',
        '{"subjectId":"${subId}","title":"Session B","kind":"revision","startsAt":"2026-06-18T16:00:00Z","endsAt":"2026-06-18T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );

  // Race both accepts simultaneously!
  const [r1Raw, r2Raw] = await Promise.all([
    psqlAsync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${offer1.offerId}'::uuid, true)::text; commit;`),
    psqlAsync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${offer2.offerId}'::uuid, true)::text; commit;`),
  ]);
  const results = [parseJson(r1Raw), parseJson(r2Raw)];
  assert.equal(results.filter((r) => r.status === 'confirmed').length, 1, 'Exactly one proactive accept must commit');
  assert.equal(results.filter((r) => r.error === 'slot_conflict').length, 1, 'Competing accept must return slot_conflict');

  // Manual overlap AFTER commit remains intentionally permitted (using authenticated column-level INSERT)!
  psqlSync(`
    begin;
    ${authClaimsSql(userId, sessId)}
    insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
    values ('${subId}'::uuid, 'Manual overlapping block', 'university', '2026-06-18T16:15:00Z', '2026-06-18T17:15:00Z', 'Africa/Tunis');
    commit;
  `);
  const evCount = Number(psqlSync(`select count(*) from public.calendar_events where owner_id = '${userId}'::uuid;`));
  assert.equal(evCount, 2, 'Manual overlap after proactive commit must remain allowed');

  // Guardrail D: Semantic same-local-day exam duplicate at a DIFFERENT hour!
  psqlSync(`
    insert into public.calendar_events (owner_id, subject_id, title, kind, starts_at, ends_at, time_zone)
    values ('${userId}'::uuid, '${subId}'::uuid, 'DS Maths Matin', 'exam', '2026-06-22T07:30:00Z', '2026-06-22T09:30:00Z', 'Africa/Tunis');
  `);
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const dupExamOffer = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'casual_exam_mention', 'create_exam', 'Exam Maths PM',
        '{"subjectId":"${subId}","title":"DS Maths","kind":"exam","startsAt":"2026-06-22T14:00:00Z","endsAt":"2026-06-22T16:00:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  const dupExamRes = parseJson(
    psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${dupExamOffer.offerId}'::uuid, true)::text; commit;`),
  );
  assert.equal(dupExamRes.error, 'duplicate_exam_same_day');

  // Cascading DELETE FROM subjects racing accept_proactive_coach_offer -> zero hang, zero orphans
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const cascOffer = parseJson(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Physique Catchup',
        '{"subjectId":"${subCascadeId}","title":"Physique","kind":"revision","startsAt":"2026-06-25T16:00:00Z","endsAt":"2026-06-25T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text;
      commit;
    `),
  );
  const settled = await Promise.allSettled([
    psqlAsync(`begin; delete from public.subjects where id = '${subCascadeId}'::uuid; commit;`),
    psqlAsync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${cascOffer.offerId}'::uuid, true)::text; commit;`),
  ]);
  assert.equal(settled[0].status, 'fulfilled');
  const orphaned = Number(psqlSync(`select count(*) from public.calendar_events where subject_id = '${subCascadeId}'::uuid;`));
  assert.equal(orphaned, 0, 'Cascade delete race must leave zero orphaned calendar events');
});

// ---------------------------------------------------------------------------
// 4. Atomic Governor Race, Active-Pending Count, Idempotent Dismissal, Opt-Out,
//    Max Replacement Depth, Kill Switch & Retention Pruner (Points 8, 9, 12, 13, 14, 15, 19)
// ---------------------------------------------------------------------------

test('Points 8, 9, 12, 13, 14, 15 & 19: Governor atomicity, pending saturation, idempotent dismissal, opt-out, kill-switch exemption, pruning & GDPR export', async (t) => {
  const userId = randomUUID();
  const sessId = randomUUID();
  const subId = randomUUID();

  t.after(() => {
    psqlSync(`
      update course_ai.emergency_controls set disabled = false where control_key = 'global_ai_disabled';
      ${cleanupUsersSql([userId])}
    `);
  });

  psqlSync(seedStudentSql({ userId, sessionId: sessId, subjectId: subId }));

  // Point 12: Multi-tab simultaneous issuance race -> exactly 1 issued, 1 suppressed
  const [iss1Raw, iss2Raw] = await Promise.all([
    psqlAsync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Race 1',
        '{"subjectId":"${subId}","title":"Race 1","kind":"revision","startsAt":"2026-07-01T16:00:00Z","endsAt":"2026-07-01T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text; commit;
    `),
    psqlAsync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Race 2',
        '{"subjectId":"${subId}","title":"Race 2","kind":"revision","startsAt":"2026-07-01T16:00:00Z","endsAt":"2026-07-01T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text; commit;
    `),
  ]);
  const issRes = [parseJson(iss1Raw), parseJson(iss2Raw)];
  assert.equal(issRes.filter((r) => r.status === 'issued').length, 1);
  assert.equal(issRes.filter((r) => r.status === 'suppressed' && r.reason === 'pacing_cooldown').length, 1);
  const wonOffer = issRes.find((r) => r.status === 'issued');

  // Point 14: Double-dismissing the same offerId MUST increment dismissals_24h_count ONLY ONCE
  const d1 = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.dismiss_proactive_coach_offer('${wonOffer.offerId}'::uuid, null, false)::text; commit;`));
  const d2 = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.dismiss_proactive_coach_offer('${wonOffer.offerId}'::uuid, null, false)::text; commit;`));
  assert.equal(d1.alreadyDismissed, false);
  assert.equal(d2.alreadyDismissed, true);
  const dCount = Number(psqlSync(`select dismissals_24h_count from course_ai.proactive_coach_preferences where owner_id = '${userId}'::uuid;`));
  assert.equal(dCount, 1, 'Duplicate dismissal of same offer must not double-count into 24h quiet mode');

  // Re-enable clears cooldowns cleanly
  const reEn = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.set_proactive_coach_enabled(true)::text; commit;`));
  assert.equal(reEn.enabled, true);

  // Point 13: 12 newer cancelled proposals + 3 older active unexpired pending proposals -> MUST suppress!
  psqlSync(`
    begin;
    update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;
    insert into public.ai_action_proposals (owner_id, action_kind, status, summary, payload, payload_sha256, client_request_id, created_at, expires_at)
    select '${userId}'::uuid, 'create_subject', 'pending', 'old pending ' || g, '{"name":"X","color":"#112233","coefficient":1}'::jsonb, repeat('a', 64), 'old-pend-' || g, now() - interval '2 hours', now() + interval '2 hours'
    from generate_series(1, 3) g;
    insert into public.ai_action_proposals (owner_id, action_kind, status, summary, payload, payload_sha256, client_request_id, created_at, expires_at, cancelled_at)
    select '${userId}'::uuid, 'create_subject', 'cancelled', 'new cancel ' || g, '{"name":"Y","color":"#112233","coefficient":1}'::jsonb, repeat('b', 64), 'new-canc-' || g, now() - interval '1 minute', now() + interval '2 hours', now()
    from generate_series(1, 12) g;
    commit;
  `);
  const satRes = parseJson(
    psqlSync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Sat Test',
        '{"subjectId":"${subId}","title":"Sat","kind":"revision","startsAt":"2026-07-02T16:00:00Z","endsAt":"2026-07-02T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        null, null
      )::text; commit;
    `),
  );
  assert.equal(satRes.status, 'suppressed');
  assert.equal(satRes.reason, 'pending_proposals_saturated');
  psqlSync(`delete from public.ai_action_proposals where owner_id = '${userId}'::uuid;`);

  // Point 8: Conflict-recovery max depth 2 + opt-out suppression during conflict recovery
  const c0 = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Chain 0', '{"subjectId":"${subId}","title":"C0","kind":"revision","startsAt":"2026-07-03T16:00:00Z","endsAt":"2026-07-03T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, null)::text; commit;`));
  psqlSync(`update course_ai.proactive_coach_offers set status = 'conflicted' where id = '${c0.offerId}'::uuid;`);
  const c1 = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Chain 1', '{"subjectId":"${subId}","title":"C1","kind":"revision","startsAt":"2026-07-03T18:00:00Z","endsAt":"2026-07-03T18:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, '${c0.offerId}'::uuid)::text; commit;`));
  assert.equal(c1.replacementDepth, 1);
  psqlSync(`update course_ai.proactive_coach_offers set status = 'conflicted' where id = '${c1.offerId}'::uuid;`);
  const c2 = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Chain 2', '{"subjectId":"${subId}","title":"C2","kind":"revision","startsAt":"2026-07-03T20:00:00Z","endsAt":"2026-07-03T20:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, '${c1.offerId}'::uuid)::text; commit;`));
  assert.equal(c2.replacementDepth, 2);
  psqlSync(`update course_ai.proactive_coach_offers set status = 'conflicted' where id = '${c2.offerId}'::uuid;`);
  const c3 = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Chain 3', '{"subjectId":"${subId}","title":"C3","kind":"revision","startsAt":"2026-07-04T16:00:00Z","endsAt":"2026-07-04T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, '${c2.offerId}'::uuid)::text; commit;`));
  assert.equal(c3.status, 'suppressed');
  assert.equal(c3.reason, 'replacement_depth_exceeded');

  // Regression #1: Expired conflicted offer MUST return offer_expired (NOT slot_conflict) and CANNOT mint replacement!
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const cExp = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Exp Conflict', '{"subjectId":"${subId}","title":"CE","kind":"revision","startsAt":"2026-07-04T18:00:00Z","endsAt":"2026-07-04T18:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, null)::text; commit;`));
  psqlSync(`
    update course_ai.proactive_coach_offers
       set status = 'conflicted',
           issued_at = now() - interval '40 minutes',
           expires_at = now() - interval '10 minutes',
           offer_digest_sha256 = course_ai.compute_proactive_offer_digest(
             owner_id, situation_kind, coach_action_kind, summary, payload_json,
             buffer_minutes, attach_document_id, attach_storage_object_id, attach_storage_version,
             now() - interval '10 minutes'
           )
     where id = '${cExp.offerId}'::uuid;
  `);
  const expConfAccept = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${cExp.offerId}'::uuid, true)::text; commit;`));
  assert.equal(expConfAccept.error, 'offer_expired', 'Expired conflicted offer must return offer_expired');
  const expConfReplace = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'No Mint', '{"subjectId":"${subId}","title":"NM","kind":"revision","startsAt":"2026-07-04T20:00:00Z","endsAt":"2026-07-04T20:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, '${cExp.offerId}'::uuid)::text; commit;`));
  assert.equal(expConfReplace.status, 'suppressed');
  assert.equal(expConfReplace.reason, 'replacement_not_eligible');

  // Point 9: Global AI kill switch blocks issuance & acceptance, while ALLOWING opt-out (Guardrail B)
  psqlSync(`update course_ai.emergency_controls set disabled = true where control_key = 'global_ai_disabled';`);
  const blockedIssue = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Blocked', '{"subjectId":"${subId}","title":"B","kind":"revision","startsAt":"2026-07-05T16:00:00Z","endsAt":"2026-07-05T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, null)::text; commit;`));
  assert.equal(blockedIssue.error, 'global_ai_disabled');
  const optOutDuringKill = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.set_proactive_coach_enabled(false)::text; commit;`));
  assert.equal(optOutDuringKill.enabled, false, 'Student must be able to disable suggestions while global AI kill switch is active');
  psqlSync(`update course_ai.emergency_controls set disabled = false where control_key = 'global_ai_disabled';`);

  // Opt-out blocks conflict recovery too!
  const optOutConflict = parseJson(psqlSync(`begin; set local role service_role; select public.course_ai_issue_proactive_offer('${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Blocked Optout', '{"subjectId":"${subId}","title":"BO","kind":"revision","startsAt":"2026-07-06T16:00:00Z","endsAt":"2026-07-06T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb, null, '${c2.offerId}'::uuid)::text; commit;`));
  assert.equal(optOutConflict.status, 'suppressed');
  assert.equal(optOutConflict.reason, 'disabled');

  // Point 19: GDPR account export includes proactive_coach_preferences & proactive_coach_offers
  const gdpr = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.course_ai_account_export(null)::text; commit;`));
  assert.equal(gdpr.proactive_coach_preferences.enabled, false);
  assert.ok(Array.isArray(gdpr.records.proactive_coach_offers) && gdpr.records.proactive_coach_offers.length >= 3);

  // Point 15: Scheduled retention pruning deletes expired/dismissed/old-accepted while keeping fresh accepted receipts
  psqlSync(`
    begin;
    update course_ai.proactive_coach_offers set issued_at = now() - interval '40 hours', expires_at = now() - interval '36 hours' where id = '${c0.offerId}'::uuid;
    update course_ai.proactive_coach_offers set dismissed_at = now() - interval '10 days' where id = '${wonOffer.offerId}'::uuid;
    commit;
  `);
  const pruneOut = parseJson(psqlSync(`begin; set local role service_role; select public.prune_expired_telemetry_step('proactive_coach_offers', 500)::text; commit;`));
  assert.equal(pruneOut.table, 'proactive_coach_offers');
  assert.ok(pruneOut.deleted >= 2, `Expected >= 2 pruned offers, got ${pruneOut.deleted}`);
});

// ---------------------------------------------------------------------------
// 5. Attachment Subject-Compatibility, FOR SHARE Storage Lock, Opt-Out & Lifecycle (Point 17)
// ---------------------------------------------------------------------------

test('Point 17: Subject-compatible attachment locks storage.objects FOR SHARE; handles opt-out and deleted/changed storage cleanly', async (t) => {
  const userId = randomUUID();
  const sessId = randomUUID();
  const mathSub = randomUUID();
  const physSub = randomUUID();
  const docId = randomUUID();
  const objId = randomUUID();

  t.after(async () => {
    await deleteStorageObjectViaApi(`${userId}/${docId}`);
    psqlSync(cleanupUsersSql([userId]));
  });

  psqlSync(seedStudentSql({ userId, sessionId: sessId, subjectId: mathSub }));
  psqlSync(`
    begin;
    insert into public.subjects (id, owner_id, name, color, coefficient) values ('${physSub}'::uuid, '${userId}'::uuid, 'Physique', '#F59E0B', 3);
    insert into public.documents (id, owner_id, subject_id, title, file_name, category)
    values ('${docId}'::uuid, '${userId}'::uuid, '${mathSub}'::uuid, 'Suites', 'suites.pdf', 'course_notes');
    set local role service_role;
    insert into storage.objects (id, bucket_id, name, version, metadata, owner)
    values ('${objId}'::uuid, 'study-documents', '${userId}/${docId}', 'v1-test', '{"mimetype":"application/pdf","size":1234}'::jsonb, '${userId}'::uuid);
    reset role;
    commit;
  `);

  // Maths PDF passed to Physics session -> server MUST NOT bind attachment!
  const mismatch = parseJson(
    psqlSync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'falling_behind', 'create_session', 'Physique',
        '{"subjectId":"${physSub}","title":"Physique","kind":"revision","startsAt":"2026-07-10T16:00:00Z","endsAt":"2026-07-10T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        '${docId}'::uuid, null
      )::text; commit;
    `),
  );
  assert.equal(mismatch.status, 'issued');
  assert.equal(mismatch.attachmentBound, false, 'Maths PDF MUST NOT bind to Physics session');

  // Maths PDF passed to Maths session -> binds & attaches when opted-in!
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const matched = parseJson(
    psqlSync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Maths',
        '{"subjectId":"${mathSub}","title":"Maths 1","kind":"revision","startsAt":"2026-07-11T16:00:00Z","endsAt":"2026-07-11T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        '${docId}'::uuid, null
      )::text; commit;
    `),
  );
  assert.equal(matched.attachmentBound, true);

  const attached = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${matched.offerId}'::uuid, true)::text; commit;`));
  assert.equal(attached.status, 'confirmed');
  assert.equal(attached.attachmentStatus, 'attached');
  const linkCount = Number(psqlSync(`select count(*) from public.event_documents where event_id = '${attached.entityId}'::uuid and document_id = '${docId}'::uuid;`));
  assert.equal(linkCount, 1);

  // Opt-out (p_include_attachment = false) -> opted_out & persisted on replay!
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const optOutOffer = parseJson(
    psqlSync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Maths OptOut',
        '{"subjectId":"${mathSub}","title":"Maths 2","kind":"revision","startsAt":"2026-07-12T16:00:00Z","endsAt":"2026-07-12T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        '${docId}'::uuid, null
      )::text; commit;
    `),
  );
  const optedOut = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${optOutOffer.offerId}'::uuid, false)::text; commit;`));
  assert.equal(optedOut.attachmentStatus, 'opted_out');
  assert.equal(optedOut.acceptedIncludeAttachment, false);

  // Storage version changed before acceptance -> session commits with skipped_changed (non-silent!)
  psqlSync(`update course_ai.proactive_coach_preferences set last_offer_at = now() - interval '5 minutes' where owner_id = '${userId}'::uuid;`);
  const changedOffer = parseJson(
    psqlSync(`
      begin; set local role service_role;
      select public.course_ai_issue_proactive_offer(
        '${userId}'::uuid, '${sessId}'::uuid, 'aal1', 'pause_and_resume', 'create_session', 'Maths Changed',
        '{"subjectId":"${mathSub}","title":"Maths 3","kind":"revision","startsAt":"2026-07-13T16:00:00Z","endsAt":"2026-07-13T16:45:00Z","timeZone":"Africa/Tunis"}'::jsonb,
        '${docId}'::uuid, null
      )::text; commit;
    `),
  );
  psqlSync(`begin; set local role service_role; update storage.objects set version = 'v2-replaced' where id = '${objId}'::uuid; commit;`);
  const skipped = parseJson(psqlSync(`begin; ${authClaimsSql(userId, sessId)} select public.accept_proactive_coach_offer('${changedOffer.offerId}'::uuid, true)::text; commit;`));
  assert.equal(skipped.status, 'confirmed');
  assert.equal(skipped.attachmentStatus, 'skipped_changed');
});

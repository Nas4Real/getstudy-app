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

function parseJsonLine(raw) {
  const line = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('{') || l.startsWith('['));
  assert.ok(line, `expected JSON line in output, got: ${raw}`);
  return JSON.parse(line);
}

function claimsSql(userId, sessionId) {
  return `set local role authenticated; set local request.jwt.claims = '${JSON.stringify({
    sub: userId,
    session_id: sessionId,
    is_anonymous: false,
  })}';`;
}

function makeTaskItems(prefix, count, dueDate = '2026-12-30') {
  return Array.from({ length: count }, (_, idx) => ({
    actionKind: 'create_task',
    summary: `${prefix} task ${idx + 1}`,
    clientRequestId: `${prefix}-item-${idx + 1}`,
    payload: {
      title: `${prefix} Task ${idx + 1}`,
      dueDate,
      priority: 'medium',
      description: 'Concurrency batch test item',
      subjectId: null,
    },
  }));
}

test('Fault #9 (C12, C45): concurrent 5-item proposal batches at 20 pending strictly enforce cap <= 25, support idempotent replay at cap, rollback partial errors atomically, and serialize against legacy single inserts', async (t) => {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);

  t.after(() => {
    psqlSync(`
      begin;
      delete from public.ai_action_proposals where owner_id = '${userId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      commit;
    `);
  });

  // 1. Privilege boundaries (C12): authenticated only, anon & service_role denied
  const privOk = psqlSync(`
    select (
      has_function_privilege('authenticated', 'public.create_ai_action_proposals_batch(text,jsonb)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.create_ai_action_proposals_batch(text,jsonb)', 'EXECUTE')
      and not has_function_privilege('service_role', 'public.create_ai_action_proposals_batch(text,jsonb)', 'EXECUTE')
    )::text;
  `);
  assert.equal(privOk, 'true', 'create_ai_action_proposals_batch must be strictly authenticated-only');

  // Seed user, active session, and exactly 20 existing pending proposals
  psqlSync(`
    begin;
    insert into auth.users (id, created_at, is_anonymous) values ('${userId}'::uuid, now(), false);
    insert into auth.sessions (id, user_id, not_after) values ('${sessionId}'::uuid, '${userId}'::uuid, now() + interval '1 hour');
    insert into public.ai_action_proposals (
      owner_id, action_kind, status, payload, payload_sha256, summary, client_request_id, created_at, expires_at
    )
    select
      '${userId}'::uuid,
      'create_task',
      'pending',
      jsonb_build_object('title', 'Seed ' || g, 'dueDate', '2026-12-30', 'priority', 'medium', 'description', null, 'subjectId', null),
      encode(sha256(convert_to('seed-' || g::text, 'UTF8')), 'hex'),
      'Seed task ' || g,
      'seed-${suffix}-' || g::text,
      now(),
      now() + interval '30 minutes'
    from generate_series(1, 20) g;
    commit;
  `);

  // 2. Reject invalid batch size (> 10) and duplicate item keys inside a single batch
  const oversized = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        'batch-over-${suffix}',
        '${JSON.stringify(makeTaskItems(`over-${suffix}`, 11))}'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(oversized.error, 'invalid_batch_size');

  const dupItems = makeTaskItems(`dup-${suffix}`, 2);
  dupItems[1].clientRequestId = dupItems[0].clientRequestId;
  const dupRes = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        'batch-dup-${suffix}',
        '${JSON.stringify(dupItems)}'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(dupRes.error, 'duplicate_batch_item_key');

  // 3. Atomic rollback on invalid item #2: item #0 and #1 MUST NOT be persisted!
  const partialBad = makeTaskItems(`atom-${suffix}`, 3);
  partialBad[2].payload.subjectId = randomUUID(); // nonexistent subject -> subject_not_found
  const atomicRes = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        'batch-atom-${suffix}',
        '${JSON.stringify(partialBad)}'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(atomicRes.error, 'subject_not_found', JSON.stringify(atomicRes));
  assert.equal(atomicRes.failedIndex, 2);

  const countAfterAtomicRollback = Number(
    psqlSync(`select count(*)::int from public.ai_action_proposals where owner_id = '${userId}'::uuid and status = 'pending';`),
  );
  assert.equal(countAfterAtomicRollback, 20, 'failed batch item must roll back all earlier items in the batch');

  // 4. FAULT #9 RACE: Submit TWO simultaneous 5-item batches while 20 proposals are pending!
  const batchAItems = makeTaskItems(`raceA-${suffix}`, 5);
  const batchBItems = makeTaskItems(`raceB-${suffix}`, 5);

  const [rawA, rawB] = await Promise.all([
    psqlAsync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        'batch-raceA-${suffix}',
        '${JSON.stringify(batchAItems)}'::jsonb
      )::text;
      commit;
    `),
    psqlAsync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        'batch-raceB-${suffix}',
        '${JSON.stringify(batchBItems)}'::jsonb
      )::text;
      commit;
    `),
  ]);

  const resA = parseJsonLine(rawA);
  const resB = parseJsonLine(rawB);
  const winners = [
    { key: `batch-raceA-${suffix}`, items: batchAItems, res: resA },
    { key: `batch-raceB-${suffix}`, items: batchBItems, res: resB },
  ].filter((x) => !x.res.error);
  const losers = [resA, resB].filter((r) => Boolean(r.error));

  assert.equal(winners.length, 1, `exactly one 5-item batch must win at 20/25: A=${JSON.stringify(resA)} B=${JSON.stringify(resB)}`);
  assert.equal(losers.length, 1);
  assert.equal(winners[0].res.createdCount, 5);
  assert.equal(winners[0].res.pendingCount, 25);
  assert.equal(losers[0].error, 'too_many_pending_proposals');

  const pendingAfterRace = Number(
    psqlSync(`select count(*)::int from public.ai_action_proposals where owner_id = '${userId}'::uuid and status = 'pending';`),
  );
  assert.equal(pendingAfterRace, 25, 'pending proposals must NEVER exceed 25 under concurrent batches');

  // 5. Idempotent replay of winning batch at cap=25 MUST succeed with reusedCount=5, createdCount=0!
  const replay = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        '${winners[0].key}',
        '${JSON.stringify(winners[0].items)}'::jsonb
      )::text;
      commit;
    `),
  );
  assert.equal(replay.error, undefined, JSON.stringify(replay));
  assert.equal(replay.reusedCount, 5);
  assert.equal(replay.createdCount, 0);
  assert.equal(replay.pendingCount, 25);

  // 6. Legacy single create_ai_action_proposal shares lock 552: at 24 pending, concurrent single + 2-item batch cannot exceed 25
  psqlSync(`
    delete from public.ai_action_proposals
     where id = (select id from public.ai_action_proposals where owner_id = '${userId}'::uuid and status = 'pending' limit 1);
  `);
  const singlePayload = JSON.stringify({
    title: 'Single race item',
    dueDate: '2026-12-30',
    priority: 'medium',
    description: null,
    subjectId: null,
  });
  const smallBatch = makeTaskItems(`small-${suffix}`, 2);
  const [singleRaw, batch2Raw] = await Promise.all([
    psqlAsync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposal(
        'create_task', '${singlePayload}'::jsonb, 'Single race', 'single-race-${suffix}'
      )::text;
      commit;
    `),
    psqlAsync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.create_ai_action_proposals_batch(
        'batch-small-${suffix}',
        '${JSON.stringify(smallBatch)}'::jsonb
      )::text;
      commit;
    `),
  ]);
  const singleRes = parseJsonLine(singleRaw);
  const batch2Res = parseJsonLine(batch2Raw);
  assert.ok(!singleRes.error, `single item should succeed at 24/25: ${JSON.stringify(singleRes)}`);
  assert.equal(batch2Res.error, 'too_many_pending_proposals', `2-item batch must be rejected at 24/25: ${JSON.stringify(batch2Res)}`);

  const finalPending = Number(
    psqlSync(`select count(*)::int from public.ai_action_proposals where owner_id = '${userId}'::uuid and status = 'pending';`),
  );
  assert.equal(finalPending, 25);
});

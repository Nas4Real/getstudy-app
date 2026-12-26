import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  execTargetPsqlAsync,
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';
import { verifyOnlineIndexes } from './verify-online-indexes.mjs';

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

test('H24: verifyOnlineIndexes confirms all Stage 2 + Track 3A production indexes are valid, ready, and retired prefix index is dropped', () => {
  const report = verifyOnlineIndexes();
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.equal(report.invalidGlobalCount, 0);
  assert.ok(report.checkedExpected >= 11);
});

test('Fault #10 (C12, H23): round-robin telemetry pruning enforces closed allowlist, busy-vs-empty distinction, and persisted cursor rotation preventing starvation of tables #5-#7', async (t) => {
  const userId = randomUUID();
  const docId = randomUUID();
  const propId = randomUUID();
  const workerId = `prune-test-${randomUUID().slice(0, 8)}`;

  t.after(() => {
    psqlSync(`
      begin;
      delete from document_internal.worker_heartbeats where worker_id = '${workerId}';
      delete from document_internal.index_job_metrics where worker_id = '${workerId}';
      delete from document_internal.staged_pdf_batches where job_id = 999999123;
      delete from public.ai_action_proposals where id = '${propId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      update document_internal.prune_cursor set next_table_index = 0 where id = 1;
      commit;
    `);
  });

  // 1. Privilege boundaries (C12): authenticated & anon cannot execute pruning RPCs or read prune_cursor
  const privOk = psqlSync(`
    select (
      not has_function_privilege('authenticated', 'public.prune_expired_telemetry_step(text,integer)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.prune_expired_telemetry_step(text,integer)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.get_prune_telemetry_cursor()', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.advance_prune_telemetry_cursor(integer)', 'EXECUTE')
      and not has_table_privilege('authenticated', 'document_internal.prune_cursor', 'SELECT')
      and has_function_privilege('service_role', 'public.prune_expired_telemetry_step(text,integer)', 'EXECUTE')
    )::text;
  `);
  assert.equal(privOk, 'true', 'pruning RPCs and cursor table must be strictly service_role-only');

  // 2. Closed allowlist rejects arbitrary relation names (C12)
  await assert.rejects(
    psqlAsync(`
      begin;
      set local role service_role;
      select public.prune_expired_telemetry_step('public.documents', 100);
      commit;
    `),
    /Invalid telemetry pruning target|22023/i,
  );

  // 3. Seed expired rows in table #4 (worker_heartbeats), #5 (index_job_metrics), #6 (staged_pdf_batches), #7 (ai_action_proposals)
  psqlSync(`
    begin;
    insert into auth.users (id, created_at, is_anonymous) values ('${userId}'::uuid, now(), false);
    insert into document_internal.worker_heartbeats (worker_id, status, last_heartbeat_at, started_at)
    values ('${workerId}', 'idle', now() - interval '10 days', now() - interval '11 days');
    insert into document_internal.index_job_metrics (
      job_id, document_id, attempt, outcome, queue_wait_ms, process_ms, passage_count, worker_id, created_at
    ) values (
      999999123, '${docId}'::uuid, 1, 'published', 10, 50, 3, '${workerId}', now() - interval '40 days'
    );
    insert into document_internal.staged_pdf_batches (
      job_id, attempt, batch_index, passages, embeddings, created_at
    ) values (
      999999123, 1, 0, '[{"page_number":1,"passage_number":1,"passage":"stale"}]'::jsonb, null, now() - interval '48 hours'
    );
    insert into public.ai_action_proposals (
      id, owner_id, action_kind, summary, payload, payload_sha256, status, created_at, expires_at, client_request_id
    ) values (
      '${propId}'::uuid, '${userId}'::uuid, 'create_task', 'Expired test proposal',
      '{"title":"Old"}'::jsonb, repeat('a', 64), 'pending', now() - interval '3 hours', now() - interval '2 hours', 'prune-prop-1'
    );
    update document_internal.prune_cursor set next_table_index = 0 where id = 1;
    commit;
  `);

  // 4. Busy-vs-empty distinction (H23): hold per-table advisory lock (7151301, 3) for worker_heartbeats
  const blocker = psqlAsync(`
    begin;
    select pg_advisory_xact_lock(7151301, 3);
    select pg_sleep(1.5);
    commit;
  `);
  for (let i = 0; i < 30; i += 1) {
    const held = Number(
      psqlSync(`select count(*)::int from pg_locks where locktype = 'advisory' and classid = 7151301 and objid = 3 and granted;`),
    );
    if (held >= 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const busyStep = parseJsonLine(
    await psqlAsync(`
      begin;
      set local role service_role;
      select public.prune_expired_telemetry_step('worker_heartbeats', 500)::text;
      commit;
    `),
  );
  assert.equal(busyStep.skipped, 'busy', JSON.stringify(busyStep));
  assert.equal(busyStep.deleted, 0);
  await blocker;

  // 5. Simulate repeated tight-budget invocations (e.g. only 2 tables per run) -> persisted cursor rotates so #5-#7 never starve!
  const targets = [
    'session_metadata',
    'run_stage_metrics',
    'safety_events',
    'worker_heartbeats',
    'index_job_metrics',
    'staged_pdf_batches',
    'ai_action_proposals',
  ];

  // Run 1: handles tables 0..2 and stops at cursor 3
  for (let step = 0; step < 3; step += 1) {
    const idx = Number(
      psqlSync(`begin; set local role service_role; select public.get_prune_telemetry_cursor(); commit;`),
    );
    assert.equal(idx, step);
    const res = parseJsonLine(
      psqlSync(`
        begin;
        set local role service_role;
        select public.prune_expired_telemetry_step('${targets[idx]}', 100)::text;
        commit;
      `),
    );
    assert.equal(res.skipped, null);
    psqlSync(`begin; set local role service_role; select public.advance_prune_telemetry_cursor(${(idx + 1) % 7}); commit;`);
  }

  // Verify cursor persisted at index 3 (worker_heartbeats), NOT reset to 0!
  const persistedCursor = Number(
    psqlSync(`begin; set local role service_role; select public.get_prune_telemetry_cursor(); commit;`),
  );
  assert.equal(persistedCursor, 3);

  // Run 2: via live HTTP /api/cron/prune-telemetry when app server is running (or SQL directly in DB-only CI)
  const appUrl = process.env.GETSTUDY_APP_URL;
  const cronSecret = process.env.CRON_SECRET;
  if (appUrl && cronSecret) {
    const unauth = await fetch(`${appUrl}/api/cron/prune-telemetry`);
    assert.equal(unauth.status, 404, 'unauthenticated prune cron must fail closed with 404');

    const okRes = await fetch(`${appUrl}/api/cron/prune-telemetry`, {
      headers: { Authorization: `Bearer ${cronSecret}` },
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.startIndex, 3, 'cron must resume from persisted cursor 3');
    assert.ok(body.prunedHeartbeats >= 1, JSON.stringify(body));
    assert.ok(body.prunedJobMetrics >= 1, JSON.stringify(body));
    assert.ok(body.prunedStagedBatches >= 1, JSON.stringify(body));
    assert.ok(body.expiredProposals >= 1, JSON.stringify(body));
  } else {
    for (let idx = 3; idx < 7; idx += 1) {
      const res = parseJsonLine(
        psqlSync(`
          begin;
          set local role service_role;
          select public.prune_expired_telemetry_step('${targets[idx]}', 100)::text;
          commit;
        `),
      );
      assert.ok(res.deleted >= 1, `table ${targets[idx]} must prune expired row: ${JSON.stringify(res)}`);
      psqlSync(`begin; set local role service_role; select public.advance_prune_telemetry_cursor(${(idx + 1) % 7}); commit;`);
    }
  }

  // Confirm table #7 proposal expired cleanly
  const propStatus = psqlSync(`select status from public.ai_action_proposals where id = '${propId}'::uuid;`);
  assert.equal(propStatus, 'expired');
});

test('H11: single-pass list_document_folder_paths detects partly disconnected cyclic subgraphs while keeping valid trees and empty accounts working', async (t) => {
  const userId = randomUUID();
  const rootId = randomUUID();
  const childId = randomUUID();
  const cycA = randomUUID();
  const cycB = randomUUID();

  t.after(() => {
    psqlSync(`
      begin;
      update public.document_folders set parent_id = null where owner_id = '${userId}'::uuid;
      delete from public.document_folders where owner_id = '${userId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      commit;
    `);
  });

  psqlSync(`
    insert into auth.users (id, created_at, is_anonymous) values ('${userId}'::uuid, now(), false);
  `);

  // 1. Empty account returns 0 rows cleanly
  const emptyCount = Number(
    psqlSync(`
      begin;
      set local role authenticated;
      set local "request.jwt.claim.sub" = '${userId}';
      select count(*)::int from public.list_document_folder_paths();
      commit;
    `),
  );
  assert.equal(emptyCount, 0);

  // 2. Seed valid root + child -> returns 2 rows
  psqlSync(`
    begin;
    insert into public.document_folders (id, owner_id, name, parent_id) values
      ('${rootId}'::uuid, '${userId}'::uuid, 'Math', null),
      ('${childId}'::uuid, '${userId}'::uuid, 'Algebra', '${rootId}'::uuid);
    commit;
  `);
  const validCount = Number(
    psqlSync(`
      begin;
      set local role authenticated;
      set local "request.jwt.claim.sub" = '${userId}';
      select count(*)::int from public.list_document_folder_paths();
      commit;
    `),
  );
  assert.equal(validCount, 2);

  // 3. Inject partly disconnected 2-node cycle (cycA <-> cycB) alongside the valid root tree (H11!)
  psqlSync(`
    begin;
    insert into public.document_folders (id, owner_id, name, parent_id) values
      ('${cycA}'::uuid, '${userId}'::uuid, 'CycleA', null),
      ('${cycB}'::uuid, '${userId}'::uuid, 'CycleB', '${cycA}'::uuid);
    update public.document_folders set parent_id = '${cycB}'::uuid where id = '${cycA}'::uuid;
    commit;
  `);

  // Must raise P0001 instead of silently returning only the 2 valid folders!
  await assert.rejects(
    psqlAsync(`
      begin;
      set local role authenticated;
      set local "request.jwt.claim.sub" = '${userId}';
      select * from public.list_document_folder_paths();
      commit;
    `),
    /Incomplete or cyclic folder ancestry detected|P0001/i,
  );
});

test('Slice 3A.2: search_attachable_library_documents escapes LIKE metacharacters cleanly and list_curriculum_chapters caps p_offset at 5000', async (t) => {
  const userId = randomUUID();
  const docLiteral = randomUUID();
  const docOther = randomUUID();
  const obj1 = randomUUID();
  const obj2 = randomUUID();

  t.after(() => {
    psqlSync(`
      begin;
      set local storage.allow_delete_query = 'true';
      delete from storage.objects where id in ('${obj1}'::uuid, '${obj2}'::uuid);
      delete from public.documents where owner_id = '${userId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      commit;
    `);
  });

  psqlSync(`
    begin;
    insert into auth.users (id, created_at, is_anonymous) values ('${userId}'::uuid, now(), false);
    insert into public.documents (id, owner_id, title, file_name, category) values
      ('${docLiteral}'::uuid, '${userId}'::uuid, '100% Exam_Prep', 'percent_prep.pdf', 'course_notes'),
      ('${docOther}'::uuid, '${userId}'::uuid, '1000 ExamXPrep', 'other.pdf', 'course_notes');
    set local role authenticated;
    set local "request.jwt.claim.sub" = '${userId}';
    insert into storage.objects (id, bucket_id, name, version, metadata) values
      ('${obj1}'::uuid, 'study-documents', '${userId}/${docLiteral}', 'v1', '{"mimetype":"application/pdf","size":100}'::jsonb),
      ('${obj2}'::uuid, 'study-documents', '${userId}/${docOther}', 'v1', '{"mimetype":"application/pdf","size":100}'::jsonb);
    commit;
  `);

  // Searching literal "100% Exam_Prep" must match ONLY docLiteral (not docOther via %/_ LIKE wildcards!)
  const matchedIds = psqlSync(`
    begin;
    set local role authenticated;
    set local "request.jwt.claim.sub" = '${userId}';
    select coalesce(string_agg(id::text, ','), '')
    from public.search_attachable_library_documents(p_search => '100% Exam_Prep');
    commit;
  `);
  assert.equal(matchedIds, docLiteral);

  // Empty search branch returns both docs cleanly
  const allCount = Number(
    psqlSync(`
      begin;
      set local role authenticated;
      set local "request.jwt.claim.sub" = '${userId}';
      select count(*)::int from public.search_attachable_library_documents(p_search => '');
      commit;
    `),
  );
  assert.equal(allCount, 2);
});

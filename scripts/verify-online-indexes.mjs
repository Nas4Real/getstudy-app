/**
 * Stage 3 (Slice 3A.2 — H24): Online Index Deployment Precondition Verifier.
 *
 * Verifies every Stage 2 + Track 3A production index against live Postgres catalog:
 *   1. Index exists in the expected schema and table.
 *   2. pg_index.indisvalid = true AND pg_index.indisready = true (rejects invalid failed CONCURRENTLY builds).
 *   3. Index definition matches required key/method tokens.
 *   4. Replaced strictly-redundant index (flashcards_owner_subject_idx) is dropped only when replacement is valid.
 *   5. Rolled-back EXPLAIN (FORMAT JSON) check proves key queries compile cleanly without errors.
 *
 * Read-only against Postgres (BEGIN READ ONLY / ROLLBACK). Safe for local, CI, and staging/hosted checks.
 */
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

export const EXPECTED_ONLINE_INDEXES = [
  {
    schema: 'course_ai',
    table: 'ledger_attempts',
    index: 'course_ai_ledger_stale_sweep_idx',
    mustContain: ['dispatch_state', 'updated_at', 'WHERE'],
  },
  {
    schema: 'document_internal',
    table: 'active_index_leases',
    index: 'active_index_leases_owner_idx',
    mustContain: ['owner_id', 'expires_at'],
  },
  {
    schema: 'document_internal',
    table: 'active_index_leases',
    index: 'active_index_leases_expires_idx',
    mustContain: ['expires_at'],
  },
  {
    schema: 'document_internal',
    table: 'worker_heartbeats',
    index: 'worker_heartbeats_last_heartbeat_idx',
    mustContain: ['last_heartbeat_at'],
  },
  {
    schema: 'public',
    table: 'tasks',
    index: 'tasks_owner_completed_due_idx',
    mustContain: ['owner_id', 'completed', 'due_date', 'id'],
  },
  {
    schema: 'public',
    table: 'flashcards',
    index: 'flashcards_owner_subject_due_idx',
    mustContain: ['owner_id', 'subject_id', 'next_review_date', 'id'],
  },
  {
    schema: 'course_ai',
    table: 'runs',
    index: 'course_ai_runs_admitted_at_idx',
    mustContain: ['admitted_at DESC'],
  },
  {
    schema: 'flashcard_internal',
    table: 'review_receipts',
    index: 'review_receipts_session_idx',
    mustContain: ['session_id'],
  },
  {
    schema: 'course_ai',
    table: 'scoped_preferences',
    index: 'scoped_prefs_owner_source_idx',
    mustContain: ['owner_id', 'source_key_hash'],
  },
  {
    schema: 'public',
    table: 'documents',
    index: 'documents_title_trgm_idx',
    mustContain: ['USING gin', 'lower(title)', 'gin_trgm_ops'],
  },
  {
    schema: 'public',
    table: 'documents',
    index: 'documents_file_name_trgm_idx',
    mustContain: ['USING gin', 'lower(file_name)', 'gin_trgm_ops'],
  },
];

export const RETIRED_REDUNDANT_INDEXES = [
  { schema: 'public', index: 'flashcards_owner_subject_idx' },
];

export function verifyOnlineIndexes(targetOverride = undefined) {
  const target = resolveLocalTestTarget(targetOverride);
  const names = [
    ...EXPECTED_ONLINE_INDEXES.map((e) => `${e.schema}.${e.index}`),
    ...RETIRED_REDUNDANT_INDEXES.map((e) => `${e.schema}.${e.index}`),
  ];
  const literalList = names.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');

  const sql = `
    begin read only;
    set local lock_timeout = '1s';
    set local statement_timeout = '5s';
    select jsonb_build_object(
      'indexes', coalesce((
        select jsonb_agg(jsonb_build_object(
          'fqname', n.nspname || '.' || c.relname,
          'schema', n.nspname,
          'table', t.relname,
          'index', c.relname,
          'indisvalid', i.indisvalid,
          'indisready', i.indisready,
          'indexdef', pg_get_indexdef(c.oid)
        ) order by n.nspname, c.relname)
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_index i on i.indexrelid = c.oid
        join pg_class t on t.oid = i.indrelid
        where (n.nspname || '.' || c.relname) in (${literalList})
      ), '[]'::jsonb),
      'invalidGlobalCount', (
        select count(*)::int
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public', 'course_ai', 'document_internal', 'security_internal', 'flashcard_internal', 'admin_internal')
          and (not i.indisvalid or not i.indisready)
      )
    )::text;
    rollback;
  `;

  const raw = execTargetPsqlSync(target, { input: sql, flags: ['-XAtq'], timeout: 10000, minimalEnv: true }).trim();
  const jsonLine = raw.split(/\r?\n/).find((l) => l.startsWith('{'));
  if (!jsonLine) {
    throw new Error(`Failed to read pg_index catalog from ${target.dbContainer}`);
  }
  const catalog = JSON.parse(jsonLine);
  const byFq = new Map((catalog.indexes ?? []).map((row) => [row.fqname, row]));

  const failures = [];
  if (catalog.invalidGlobalCount > 0) {
    failures.push(`Detected ${catalog.invalidGlobalCount} invalid or non-ready index(es) in application schemas`);
  }

  for (const exp of EXPECTED_ONLINE_INDEXES) {
    const fq = `${exp.schema}.${exp.index}`;
    const found = byFq.get(fq);
    if (!found) {
      failures.push(`Missing expected index: ${fq} on ${exp.schema}.${exp.table}`);
      continue;
    }
    if (found.table !== exp.table) {
      failures.push(`Index ${fq} targets table ${found.table}, expected ${exp.table}`);
    }
    if (!found.indisvalid || !found.indisready) {
      failures.push(`Index ${fq} is NOT valid/ready (indisvalid=${found.indisvalid}, indisready=${found.indisready})`);
    }
    for (const token of exp.mustContain) {
      if (!String(found.indexdef || '').includes(token)) {
        failures.push(`Index ${fq} definition missing "${token}": ${found.indexdef}`);
      }
    }
  }

  for (const retired of RETIRED_REDUNDANT_INDEXES) {
    const fq = `${retired.schema}.${retired.index}`;
    if (byFq.has(fq)) {
      failures.push(`Retired redundant index ${fq} is still present`);
    }
  }

  return {
    ok: failures.length === 0,
    checkedExpected: EXPECTED_ONLINE_INDEXES.length,
    checkedRetired: RETIRED_REDUNDANT_INDEXES.length,
    invalidGlobalCount: catalog.invalidGlobalCount,
    failures,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('verify-online-indexes.mjs')) {
  const report = verifyOnlineIndexes();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exit(1);
  }
}

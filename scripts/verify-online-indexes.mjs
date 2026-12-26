/**
 * Stage 3 (Slice 3A.2 — H24) & Release Candidate Hardening:
 * Online Index Deployment Precondition Verifier.
 *
 * Verifies every Stage 2 + Track 3A production index against a live Postgres catalog
 * (either an explicit remote Postgres URL via `--database-url` / `GETSTUDY_ONLINE_INDEX_DATABASE_URL`,
 * or the local disposable Docker container when running locally/CI):
 *   1. Exact schema, table, and index name.
 *   2. Exact access method (pg_am.amname: btree or gin) and uniqueness (indisunique = false).
 *   3. Exact normalized key/expression list (column order, DESC direction, opclasses).
 *   4. Exact normalized partial WHERE predicate (rejects missing or mismatched predicates).
 *   5. pg_index.indisvalid = true AND pg_index.indisready = true (rejects invalid failed CONCURRENTLY builds)
 *      plus zero invalid/non-ready indexes anywhere across application schemas.
 *   6. Two explicit lifecycle modes:
 *      - `--pre-drop`: runs BEFORE transactional migrations 20261223120000-20261224140000 on a 72-migration DB;
 *        verifies the 9 pre-existing-table indexes (excluding the 2 indexes on new table
 *        `document_internal.active_index_leases` created by 20261224130500) and allows
 *        `public.flashcards_owner_subject_idx` to still exist prior to drop.
 *      - default (`post-migration`): verifies all 11 expected indexes AND asserts retired
 *        `public.flashcards_owner_subject_idx` has been dropped.
 *
 * Read-only against Postgres (BEGIN READ ONLY / ROLLBACK). Fails closed if `--remote` is requested
 * without a valid TLS remote URL — never silently falls back to local Docker!
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

export const EXPECTED_ONLINE_INDEXES = [
  {
    schema: 'course_ai',
    table: 'ledger_attempts',
    index: 'course_ai_ledger_stale_sweep_idx',
    method: 'btree',
    unique: false,
    keys: ['dispatch_state', 'updated_at'],
    predicate: "(dispatch_state = ANY (ARRAY['reserved'::text, 'sending'::text, 'uncertain_quarantined'::text]))",
    createdWithNewTable: false,
  },
  {
    schema: 'document_internal',
    table: 'active_index_leases',
    index: 'active_index_leases_owner_idx',
    method: 'btree',
    unique: false,
    keys: ['owner_id', 'expires_at'],
    predicate: null,
    createdWithNewTable: true,
  },
  {
    schema: 'document_internal',
    table: 'active_index_leases',
    index: 'active_index_leases_expires_idx',
    method: 'btree',
    unique: false,
    keys: ['expires_at'],
    predicate: null,
    createdWithNewTable: true,
  },
  {
    schema: 'document_internal',
    table: 'worker_heartbeats',
    index: 'worker_heartbeats_last_heartbeat_idx',
    method: 'btree',
    unique: false,
    keys: ['last_heartbeat_at'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'public',
    table: 'tasks',
    index: 'tasks_owner_completed_due_idx',
    method: 'btree',
    unique: false,
    keys: ['owner_id', 'completed', 'due_date', 'id'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'public',
    table: 'flashcards',
    index: 'flashcards_owner_subject_due_idx',
    method: 'btree',
    unique: false,
    keys: ['owner_id', 'subject_id', 'next_review_date', 'id'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'course_ai',
    table: 'runs',
    index: 'course_ai_runs_admitted_at_idx',
    method: 'btree',
    unique: false,
    keys: ['admitted_at DESC'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'flashcard_internal',
    table: 'review_receipts',
    index: 'review_receipts_session_idx',
    method: 'btree',
    unique: false,
    keys: ['session_id'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'course_ai',
    table: 'scoped_preferences',
    index: 'scoped_prefs_owner_source_idx',
    method: 'btree',
    unique: false,
    keys: ['owner_id', 'source_key_hash'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'public',
    table: 'documents',
    index: 'documents_title_trgm_idx',
    method: 'gin',
    unique: false,
    keys: ['lower(title) gin_trgm_ops'],
    predicate: null,
    createdWithNewTable: false,
  },
  {
    schema: 'public',
    table: 'documents',
    index: 'documents_file_name_trgm_idx',
    method: 'gin',
    unique: false,
    keys: ['lower(file_name) gin_trgm_ops'],
    predicate: null,
    createdWithNewTable: false,
  },
];

export const RETIRED_REDUNDANT_INDEXES = [
  { schema: 'public', index: 'flashcards_owner_subject_idx' },
];

export function selectExpectedIndexesForMode(preDrop = false) {
  return preDrop
    ? EXPECTED_ONLINE_INDEXES.filter((idx) => !idx.createdWithNewTable)
    : EXPECTED_ONLINE_INDEXES;
}

export function normalizeSqlExpr(raw) {
  if (raw == null) return null;
  return String(raw)
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\bextensions\.gin_trgm_ops\b/g, 'gin_trgm_ops')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');
}

export function extractNormalizedIndexKeys(indexdef) {
  const text = String(indexdef || '');
  const usingMatch = text.match(/\bUSING\s+[a-z0-9_]+\s*\(/i);
  if (!usingMatch || usingMatch.index === undefined) return null;
  const openIdx = usingMatch.index + usingMatch[0].length - 1;
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) return null;
  const inner = text.slice(openIdx + 1, closeIdx);
  const parts = [];
  let buf = '';
  let d = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '(') d += 1;
    else if (ch === ')') d -= 1;
    if (ch === ',' && d === 0) {
      parts.push(normalizeSqlExpr(buf));
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(normalizeSqlExpr(buf));
  return parts;
}

export function validateIndexCatalogRow(exp, found) {
  const fq = `${exp.schema}.${exp.index}`;
  const errors = [];
  if (!found) {
    return [`Missing expected index: ${fq} on ${exp.schema}.${exp.table}`];
  }
  if (found.schema !== exp.schema) {
    errors.push(`Index ${fq} found in schema ${found.schema}, expected ${exp.schema}`);
  }
  if (found.table !== exp.table) {
    errors.push(`Index ${fq} targets table ${found.table}, expected ${exp.table}`);
  }
  if (found.method !== exp.method) {
    errors.push(`Index ${fq} uses access method ${found.method}, expected ${exp.method}`);
  }
  if (Boolean(found.indisunique) !== Boolean(exp.unique)) {
    errors.push(`Index ${fq} uniqueness mismatch (indisunique=${found.indisunique}, expected ${exp.unique})`);
  }
  if (!found.indisvalid || !found.indisready) {
    errors.push(`Index ${fq} is NOT valid/ready (indisvalid=${found.indisvalid}, indisready=${found.indisready})`);
  }

  const actualKeys = extractNormalizedIndexKeys(found.indexdef);
  const expectedKeys = exp.keys.map((k) => normalizeSqlExpr(k));
  if (!actualKeys || actualKeys.length !== expectedKeys.length || actualKeys.some((k, i) => k !== expectedKeys[i])) {
    errors.push(
      `Index ${fq} key/expression definition mismatch: actual=${JSON.stringify(actualKeys)}, expected=${JSON.stringify(expectedKeys)} (indexdef=${found.indexdef})`,
    );
  }

  const actualPred = normalizeSqlExpr(found.predicate ?? null);
  const expectedPred = normalizeSqlExpr(exp.predicate ?? null);
  if (actualPred !== expectedPred) {
    errors.push(
      `Index ${fq} predicate mismatch: actual=${JSON.stringify(actualPred)}, expected=${JSON.stringify(expectedPred)}`,
    );
  }

  return errors;
}

export function validateRemoteDatabaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Remote database URL is required when --remote or --database-url is specified (refusing implicit local Docker fallback).');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid --database-url / GETSTUDY_ONLINE_INDEX_DATABASE_URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported database URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const sslmode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  if (!isLoopback && sslmode !== 'require' && sslmode !== 'verify-ca' && sslmode !== 'verify-full') {
    throw new Error(`Remote database URL for ${host} must explicitly specify sslmode=require|verify-ca|verify-full.`);
  }
  return {
    url: trimmed,
    host,
    port: parsed.port || '5432',
    database: parsed.pathname.replace(/^\//, '') || 'postgres',
    isLoopback,
  };
}

function execRemotePsqlReadOnlySync(databaseUrl, sql) {
  const safeMeta = validateRemoteDatabaseUrl(databaseUrl);
  const output = execFileSync(
    'psql',
    ['-XAtq', '-v', 'ON_ERROR_STOP=1', safeMeta.url],
    {
      input: sql,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        PATH: process.env.PATH || '',
        SYSTEMROOT: process.env.SYSTEMROOT || '',
        PGCONNECT_TIMEOUT: '10',
        PGAPPNAME: 'getstudy-verify-online-indexes',
      },
    },
  );
  return { raw: output.trim(), targetIdentity: { mode: 'remote-psql', host: safeMeta.host, port: safeMeta.port, database: safeMeta.database } };
}

export function verifyOnlineIndexes(targetOverride = undefined, options = {}) {
  const preDrop = options.preDrop === true || options.requireRetiredDropped === false;
  const requireRetiredDropped = !preDrop;
  const expectedIndexes = selectExpectedIndexesForMode(preDrop);
  const remoteFlag = options.remote === true;
  const explicitDatabaseUrl = (options.databaseUrl ?? process.env.GETSTUDY_ONLINE_INDEX_DATABASE_URL ?? '').trim();

  if (remoteFlag && !explicitDatabaseUrl) {
    throw new Error('--remote was specified without --database-url or GETSTUDY_ONLINE_INDEX_DATABASE_URL (refusing local Docker fallback).');
  }

  const names = [
    ...expectedIndexes.map((e) => `${e.schema}.${e.index}`),
    ...RETIRED_REDUNDANT_INDEXES.map((e) => `${e.schema}.${e.index}`),
  ];
  const literalList = names.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');

  const sql = `
    begin read only;
    set local lock_timeout = '1s';
    set local statement_timeout = '5s';
    select jsonb_build_object(
      'databaseName', current_database(),
      'serverAddr', coalesce(host(inet_server_addr()), 'local-socket'),
      'indexes', coalesce((
        select jsonb_agg(jsonb_build_object(
          'fqname', n.nspname || '.' || c.relname,
          'schema', n.nspname,
          'table', t.relname,
          'index', c.relname,
          'method', am.amname,
          'indisunique', i.indisunique,
          'indisvalid', i.indisvalid,
          'indisready', i.indisready,
          'predicate', pg_get_expr(i.indpred, i.indrelid),
          'indexdef', pg_get_indexdef(c.oid)
        ) order by n.nspname, c.relname)
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_index i on i.indexrelid = c.oid
        join pg_class t on t.oid = i.indrelid
        join pg_am am on am.oid = c.relam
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

  let raw;
  let targetIdentity;
  if (explicitDatabaseUrl) {
    const res = execRemotePsqlReadOnlySync(explicitDatabaseUrl, sql);
    raw = res.raw;
    targetIdentity = res.targetIdentity;
  } else {
    const target = resolveLocalTestTarget(targetOverride);
    raw = execTargetPsqlSync(target, { input: sql, flags: ['-XAtq'], timeout: 10000, minimalEnv: true }).trim();
    targetIdentity = { mode: 'local-docker', dbContainer: target.dbContainer, projectId: target.projectId };
  }

  const jsonLine = raw.split(/\r?\n/).find((l) => l.startsWith('{'));
  if (!jsonLine) {
    throw new Error(`Failed to read pg_index catalog from ${JSON.stringify(targetIdentity)}`);
  }
  const catalog = JSON.parse(jsonLine);
  const byFq = new Map((catalog.indexes ?? []).map((row) => [row.fqname, row]));

  const failures = [];
  if (catalog.invalidGlobalCount > 0) {
    failures.push(`Detected ${catalog.invalidGlobalCount} invalid or non-ready index(es) in application schemas`);
  }

  for (const exp of expectedIndexes) {
    const fq = `${exp.schema}.${exp.index}`;
    failures.push(...validateIndexCatalogRow(exp, byFq.get(fq)));
  }

  if (requireRetiredDropped) {
    for (const retired of RETIRED_REDUNDANT_INDEXES) {
      const fq = `${retired.schema}.${retired.index}`;
      if (byFq.has(fq)) {
        failures.push(`Retired redundant index ${fq} is still present`);
      }
    }
  }

  return {
    ok: failures.length === 0,
    mode: preDrop ? 'pre-drop' : 'post-migration',
    target: {
      ...targetIdentity,
      databaseName: catalog.databaseName ?? null,
      serverAddr: catalog.serverAddr ?? null,
    },
    checkedExpected: expectedIndexes.length,
    checkedRetired: requireRetiredDropped ? RETIRED_REDUNDANT_INDEXES.length : 0,
    invalidGlobalCount: catalog.invalidGlobalCount,
    failures,
  };
}

function parseCliArgs(argv) {
  let preDrop = false;
  let remote = false;
  let databaseUrl = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pre-drop') preDrop = true;
    else if (arg === '--remote') remote = true;
    else if (arg === '--database-url') {
      databaseUrl = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--database-url=')) {
      databaseUrl = arg.slice('--database-url='.length);
    }
  }
  return { preDrop, remote, databaseUrl };
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('verify-online-indexes.mjs')
) {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = verifyOnlineIndexes(undefined, {
    preDrop: cli.preDrop,
    remote: cli.remote,
    databaseUrl: cli.databaseUrl || undefined,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exit(1);
  }
}

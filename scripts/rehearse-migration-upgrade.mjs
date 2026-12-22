import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const PROJECT_ID = 'gsb2rehearsal';
const DB_CONTAINER = `supabase_db_${PROJECT_ID}`;
const DOCKER_HOST = process.platform === 'win32'
  ? 'npipe:////./pipe/dockerDesktopLinuxEngine'
  : process.env.DOCKER_HOST;

const LEGACY_MISSING_VERSIONS = [
  { version: '20261215025000', name: 'document_provenance_projection' },
  { version: '20261215030000', name: 'course_ai_receipt_telemetry' },
  { version: '20261215035000', name: 'ai_proposals_db_kill_switch' },
  { version: '20261215040000', name: 'course_ai_workflow_envelopes' },
  { version: '20261215045000', name: 'ai_workspace_extended_proposals' },
  { version: '20261215050000', name: 'course_ai_privacy_revocation_epochs' },
];

const PORT_PREFIX = process.env.GETSTUDY_B2_PORT_PREFIX ?? '5642';
if (!/^\d{4}$/.test(PORT_PREFIX) || PORT_PREFIX === '5542') {
  throw new Error(`Invalid disposable port prefix: ${PORT_PREFIX}`);
}

const FORWARD_MIGRATION_PREFIX = '20261220';

const CATALOG_SNAPSHOT_SQL = `
begin read only;
set local lock_timeout = '2s';
set local statement_timeout = '10s';
select jsonb_build_object(
  'recordedVersions', coalesce((
    select jsonb_agg(version order by version)
    from supabase_migrations.schema_migrations
  ), '[]'::jsonb),
  'tables', coalesce((
    select jsonb_agg(table_schema || '.' || table_name order by table_schema, table_name)
    from information_schema.tables
    where table_schema in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
      and table_type = 'BASE TABLE'
  ), '[]'::jsonb),
  'views', coalesce((
    select jsonb_agg(table_schema || '.' || table_name order by table_schema, table_name)
    from information_schema.tables
    where table_schema in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
      and table_type = 'VIEW'
  ), '[]'::jsonb),
  'rls', coalesce((
    select jsonb_agg(
      n.nspname || '.' || c.relname || ':' || c.relrowsecurity::text || ':' || c.relforcerowsecurity::text
      order by n.nspname, c.relname
    )
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r'
      and n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
  ), '[]'::jsonb),
  'schemaAcls', coalesce((
    select jsonb_agg(
      n.nspname || ':' || coalesce((select string_agg(a::text, ',' order by a::text) from unnest(n.nspacl) a), '')
      order by n.nspname
    )
    from pg_namespace n
    where n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
  ), '[]'::jsonb),
  'tableAcls', coalesce((
    select jsonb_agg(
      n.nspname || '.' || c.relname || ':' || coalesce((
        select string_agg(
          coalesce(nullif(a.grantee::regrole::text, '-'), 'PUBLIC') || '=' || a.privilege_type || case when a.is_grantable then '*' else '' end,
          ',' order by coalesce(nullif(a.grantee::regrole::text, '-'), 'PUBLIC'), a.privilege_type, a.is_grantable
        )
        from aclexplode(coalesce(c.relacl, acldefault('r'::"char", c.relowner))) a
      ), '')
      order by n.nspname, c.relname
    )
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'v')
      and (
        n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
        or (n.nspname = 'pgmq' and c.relname in ('q_getstudy_pdf_index', 'a_getstudy_pdf_index'))
      )
  ), '[]'::jsonb),
  'columnAcls', coalesce((
    select jsonb_agg(
      n.nspname || '.' || c.relname || '.' || a.attname || ':' ||
      coalesce((select string_agg(acl::text, ',' order by acl::text) from unnest(a.attacl) acl), '')
      order by n.nspname, c.relname, a.attnum
    )
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where a.attnum > 0
      and not a.attisdropped
      and a.attacl is not null
      and n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
  ), '[]'::jsonb),
  'columns', coalesce((
    select jsonb_agg(
      table_schema || '.' || table_name || '.' || column_name || ':' || udt_name || ':' || is_nullable || ':' || coalesce(column_default, '')
      order by table_schema, table_name, ordinal_position
    )
    from information_schema.columns
    where table_schema in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
  ), '[]'::jsonb),
  'constraints', coalesce((
    select jsonb_agg(
      n.nspname || '.' || t.relname || '.' || c.conname || ':' || c.contype::text || ':' || pg_get_constraintdef(c.oid)
      order by n.nspname, t.relname, c.conname
    )
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
  ), '[]'::jsonb),
  'indexes', coalesce((
    select jsonb_agg(
      schemaname || '.' || tablename || '.' || indexname || ':' || indexdef
      order by schemaname, tablename, indexname
    )
    from pg_indexes
    where schemaname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
       or (schemaname = 'pgmq' and tablename in ('q_getstudy_pdf_index', 'a_getstudy_pdf_index'))
  ), '[]'::jsonb),
  'triggers', coalesce((
    select jsonb_agg(
      n.nspname || '.' || t.relname || '.' || tg.tgname || ':' || pg_get_triggerdef(tg.oid)
      order by n.nspname, t.relname, tg.tgname
    )
    from pg_trigger tg
    join pg_class t on t.oid = tg.tgrelid
    join pg_namespace n on n.oid = t.relnamespace
    where not tg.tgisinternal
      and (
        n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
        or (n.nspname = 'storage' and t.relname = 'objects')
      )
  ), '[]'::jsonb),
  'policies', coalesce((
    select jsonb_agg(
      schemaname || '.' || tablename || '.' || policyname || ':' ||
      permissive::text || ':' || array_to_string(roles, ',') || ':' ||
      cmd::text || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '')
      order by schemaname, tablename, policyname
    )
    from pg_policies
    where schemaname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
       or (schemaname = 'storage' and tablename = 'objects')
  ), '[]'::jsonb),
  'functions', coalesce((
    select jsonb_agg(
      n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' ||
      p.prosecdef::text || ':' || p.provolatile::text || ':' ||
      coalesce((select string_agg(a::text, ',' order by a::text) from unnest(p.proacl) a), '') || ':' ||
      md5(pg_get_functiondef(p.oid))
      order by n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
    )
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal', 'flashcard_internal', 'admin_internal', 'security_internal')
  ), '[]'::jsonb)
)::text;
rollback;
`;

function runSupabase(args, cwd, timeout = 300000) {
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'cmd.exe' : 'npm';
  const fullArgs = isWin
    ? ['/d', '/s', '/c', 'npm.cmd', 'exec', '--yes', '--package=supabase@2.119.0', '--', 'supabase', ...args]
    : ['exec', '--yes', '--package=supabase@2.119.0', '--', 'supabase', ...args];
  return execFileSync(cmd, fullArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function dockerExec(args, { input, timeout = 120000 } = {}) {
  const prefix = DOCKER_HOST ? ['--host', DOCKER_HOST] : [];
  return execFileSync('docker', [...prefix, 'exec', ...(input !== undefined ? ['-i'] : []), DB_CONTAINER, ...args], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function psql(sql, db = 'postgres') {
  return dockerExec(['psql', '-XAtq', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'], { input: sql });
}

function captureCatalog(db = 'postgres') {
  const out = psql(CATALOG_SNAPSHOT_SQL, db).trim();
  const jsonLine = out.split(/\r?\n/).find((line) => line.startsWith('{'));
  if (!jsonLine) {
    throw new Error(`Failed to capture catalog snapshot from ${db}`);
  }
  return JSON.parse(jsonLine);
}

function diffCatalogs(clean, upgraded) {
  const diffs = [];
  for (const key of Object.keys(clean)) {
    const a = clean[key] ?? [];
    const b = upgraded[key] ?? [];
    const setA = new Set(a);
    const setB = new Set(b);
    const onlyInClean = a.filter((x) => !setB.has(x));
    const onlyInUpgraded = b.filter((x) => !setA.has(x));
    if (onlyInClean.length > 0 || onlyInUpgraded.length > 0) {
      diffs.push({ section: key, onlyInClean, onlyInUpgraded });
    }
  }
  return diffs;
}

function main() {
  const startedAt = performance.now();
  const workDir = mkdtempSync(path.join(tmpdir(), 'getstudy-b2-'));
  const supabaseDir = path.join(workDir, 'supabase');
  const migrationsDir = path.join(supabaseDir, 'migrations');
  const testsDir = path.join(supabaseDir, 'tests', 'database');
  const heldDir = path.join(workDir, 'held-forward-migrations');
  let started = false;

  try {
    cpSync(path.join(ROOT_DIR, 'supabase', 'migrations'), migrationsDir, { recursive: true });
    cpSync(path.join(ROOT_DIR, 'supabase', 'tests', 'database'), testsDir, { recursive: true });

    const configRaw = readFileSync(path.join(ROOT_DIR, 'supabase', 'config.toml'), 'utf8');
    const isolatedConfig = configRaw
      .replace(/^project_id\s*=\s*"[^"]*"/m, `project_id = "${PROJECT_ID}"`)
      .replaceAll('5542', PORT_PREFIX);
    writeFileSync(path.join(supabaseDir, 'config.toml'), isolatedConfig, 'utf8');

    // Mark started BEFORE invoking supabase start so partial-start containers/volumes are always torn down.
    started = true;
    runSupabase([
      'start',
      '-x',
      'realtime,imgproxy,postgres-meta,studio,edge-runtime,logflare,vector,supavisor',
    ], workDir, 300000);

    // Path A: Clean install from scratch (all disk migrations).
    runSupabase(['migration', 'up', '--local'], workDir, 180000);
    const cleanCatalog = captureCatalog('postgres');
    const pgtapCleanOut = runSupabase(['test', 'db'], workDir, 300000);

    // Path B: Simulate legacy 56-row ledger state (62 migrations applied, 6 historical 20261215* unrecorded).
    const allMigrations = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    const forwardMigrations = allMigrations.filter((f) => f >= FORWARD_MIGRATION_PREFIX);
    if (forwardMigrations.length === 0) {
      throw new Error('Expected at least one forward migration to rehearse');
    }
    cpSync(migrationsDir, heldDir, { recursive: true });
    for (const file of forwardMigrations) {
      rmSync(path.join(migrationsDir, file));
    }

    runSupabase(['db', 'reset', '--local', '--no-seed'], workDir, 300000);
    const missingCsv = LEGACY_MISSING_VERSIONS.map((m) => `'${m.version}'`).join(', ');
    psql(`delete from supabase_migrations.schema_migrations where version in (${missingCsv});`);

    const preRepairCount = Number(
      psql(`select count(*)::int from supabase_migrations.schema_migrations;`).trim(),
    );
    const expectedPreRepairCount = allMigrations.length - forwardMigrations.length - LEGACY_MISSING_VERSIONS.length;
    if (preRepairCount !== expectedPreRepairCount) {
      throw new Error(`Expected ${expectedPreRepairCount} recorded versions pre-repair, got ${preRepairCount}`);
    }

    // Seed a synthetic user + subject to verify backup/restore preserves actual pre-change state.
    const backupSentinelSubject = 'B2 Backup Sentinel Subject';
    psql(`
      insert into auth.users(id, created_at) values ('99000000-0000-4000-8000-000000000001', now());
      insert into public.subjects(id, owner_id, name, color)
      values ('99000000-0000-4000-8000-000000000002', '99000000-0000-4000-8000-000000000001', '${backupSentinelSubject}', '#112233');
    `);

    const preRepairCatalog = captureCatalog('postgres');

    // Create actual custom-format backup dump of pre-change state and restore it cleanly with --exit-on-error.
    dockerExec([
      'pg_dump', '-U', 'supabase_admin', '-d', 'postgres', '-Fc',
      '--schema=auth', '--schema=storage', '--schema=supabase_migrations',
      '--schema=public', '--schema=course_ai', '--schema=assistant_internal',
      '--schema=document_internal', '--schema=flashcard_internal',
      '-f', '/tmp/b2_pre_repair.dump',
    ]);
    const toc = dockerExec(['pg_restore', '--list', '/tmp/b2_pre_repair.dump']);
    if (!toc.includes('schema_migrations') || !toc.includes('owner_privacy_state')) {
      throw new Error('Backup TOC missing expected schema_migrations or owner_privacy_state entries');
    }
    dockerExec(['psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'drop database if exists b2_restore_check;']);
    dockerExec(['psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'create database b2_restore_check;']);
    dockerExec([
      'psql', '-U', 'supabase_admin', '-d', 'b2_restore_check', '-v', 'ON_ERROR_STOP=1', '-c',
      [
        'drop schema if exists public cascade;',
        'create schema if not exists extensions;',
        'create extension if not exists pgcrypto with schema extensions;',
        'create extension if not exists "uuid-ossp" with schema extensions;',
        'create extension if not exists pg_trgm with schema extensions;',
        'create extension if not exists unaccent with schema extensions;',
        'create extension if not exists vector with schema extensions;',
        'create extension if not exists pgmq;',
        "select pgmq.create('getstudy_pdf_index');",
      ].join(' '),
    ]);
    dockerExec([
      'pg_restore', '-U', 'supabase_admin', '-d', 'b2_restore_check', '--exit-on-error',
      '/tmp/b2_pre_repair.dump',
    ]);
    // Re-apply non-extension pgmq indexes/grants is excluded from app-schema restore; compare all 5 app + storage schemas + sentinel data.
    const restoredCheck = psql(`
      select jsonb_build_object(
        'recordedCount', (select count(*)::int from supabase_migrations.schema_migrations),
        'sentinelFound', exists(select 1 from public.subjects where id = '99000000-0000-4000-8000-000000000002' and name = '${backupSentinelSubject}')
      )::text;
    `, 'b2_restore_check').trim();
    const restoredParsed = JSON.parse(restoredCheck);
    if (restoredParsed.recordedCount !== expectedPreRepairCount || !restoredParsed.sentinelFound) {
      throw new Error(`Backup restore verification failed: ${restoredCheck}`);
    }
    const restoredCatalog = captureCatalog('b2_restore_check');
    const normalizeBetweenParens = (s) => s.replaceAll('(', '').replaceAll(')', '');
    const restoreDiffs = diffCatalogs(preRepairCatalog, restoredCatalog).filter((d) => {
      if (d.section === 'tableAcls' || d.section === 'indexes') {
        return !(
          d.onlyInClean.every((x) => x.startsWith('pgmq.'))
          && d.onlyInUpgraded.every((x) => x.startsWith('pgmq.'))
        );
      }
      if (d.section === 'schemaAcls') {
        // pg_dump omits the built-in PUBLIC=U grant on schema public when public is dropped & recreated.
        const stripPublicBuiltin = (x) => x.replace(/^public:=U\/pg_database_owner,/, 'public:');
        const a = d.onlyInClean.map(stripPublicBuiltin).sort();
        const b = d.onlyInUpgraded.map(stripPublicBuiltin).sort();
        return JSON.stringify(a) !== JSON.stringify(b);
      }
      if (d.section === 'constraints') {
        // pg_dump expands `BETWEEN a AND b` into `(x >= a) AND (x <= b)` which flattens one paren level on re-parse.
        const a = d.onlyInClean.map(normalizeBetweenParens).sort();
        const b = d.onlyInUpgraded.map(normalizeBetweenParens).sort();
        return JSON.stringify(a) !== JSON.stringify(b);
      }
      return true;
    });
    if (restoreDiffs.length > 0) {
      throw new Error(`Backup restore catalog mismatch: ${JSON.stringify(restoreDiffs)}`);
    }
    dockerExec(['psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'drop database if exists b2_restore_check;']);

    // Clean sentinel rows before running pgTAP & forward upgrade.
    psql(`delete from auth.users where id = '99000000-0000-4000-8000-000000000001';`);

    // Verify behavior of ALL 6 unrecorded migrations' objects BEFORE touching schema_migrations.
    const preRepairSuites = [
      'ai_memory_and_proposals.test.sql',
      'course_ai_ledger.test.sql',
      'course_ai_workflow_envelopes.test.sql',
      'course_ai_retention.test.sql',
      'course_ai_studio_ops.test.sql',
    ];
    for (const suite of preRepairSuites) {
      const sql = readFileSync(path.join(testsDir, suite), 'utf8');
      const out = psql(sql);
      if (!/^ok /m.test(out) || /^not ok /m.test(out) || /^# Looks like you (failed|planned)/m.test(out)) {
        throw new Error(`Pre-repair behavior verification failed in ${suite}`);
      }
    }

    // Repair ONLY the 6 verified ledger versions, restore forward migrations, and run migration up.
    const repairSql = LEGACY_MISSING_VERSIONS.map(
      (m) => `insert into supabase_migrations.schema_migrations(version, name) values ('${m.version}', '${m.name}') on conflict (version) do nothing;`,
    ).join('\n');
    psql(repairSql);

    for (const file of forwardMigrations) {
      renameSync(path.join(heldDir, file), path.join(migrationsDir, file));
    }
    runSupabase(['migration', 'up', '--local'], workDir, 180000);

    const upgradedCatalog = captureCatalog('postgres');
    const diffs = diffCatalogs(cleanCatalog, upgradedCatalog);
    const pgtapUpgradeOut = runSupabase(['test', 'db'], workDir, 300000);

    const report = {
      ok: diffs.length === 0,
      projectId: PROJECT_ID,
      totalMigrations: allMigrations.length,
      preRepairRecordedCount: preRepairCount,
      repairedHistoricalCount: LEGACY_MISSING_VERSIONS.length,
      forwardMigrationsApplied: forwardMigrations,
      backupRestoreVerified: true,
      backupRestoreCatalogDiffCount: restoreDiffs.length,
      preRepairBehaviorSuitesVerified: preRepairSuites,
      catalogSummary: {
        tables: upgradedCatalog.tables.length,
        views: upgradedCatalog.views.length,
        rls: upgradedCatalog.rls.length,
        schemaAcls: upgradedCatalog.schemaAcls.length,
        tableAcls: upgradedCatalog.tableAcls.length,
        columnAcls: upgradedCatalog.columnAcls.length,
        columns: upgradedCatalog.columns.length,
        constraints: upgradedCatalog.constraints.length,
        indexes: upgradedCatalog.indexes.length,
        triggers: upgradedCatalog.triggers.length,
        policies: upgradedCatalog.policies.length,
        functions: upgradedCatalog.functions.length,
        recordedVersions: upgradedCatalog.recordedVersions.length,
      },
      catalogDiffCount: diffs.length,
      catalogDiffs: diffs,
      pgtapCleanSummary: pgtapCleanOut.trim().split(/\r?\n/).slice(-3),
      pgtapUpgradeSummary: pgtapUpgradeOut.trim().split(/\r?\n/).slice(-3),
      durationMs: Math.round(performance.now() - startedAt),
    };
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    if (started) {
      try {
        runSupabase(['stop', '--no-backup'], workDir, 120000);
      } catch (err) {
        console.error('Warning: failed to stop disposable rehearsal stack:', err.message);
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

function listDiskMigrations(rootDir = defaultRoot) {
  const dir = path.join(rootDir, 'supabase', 'migrations');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((file) => {
      const fullPath = path.join(dir, file);
      const raw = readFileSync(fullPath);
      const sha256 = createHash('sha256').update(raw).digest('hex');
      const version = file.split('_')[0];
      return { version, file, sha256 };
    });
}

const READ_ONLY_CATALOG_SQL = `
begin read only;
set local lock_timeout = '1s';
set local statement_timeout = '5s';
select jsonb_build_object(
  'recordedVersions', coalesce((
    select jsonb_agg(version order by version)
    from supabase_migrations.schema_migrations
  ), '[]'::jsonb),
  'tableCount', (
    select count(*)::int
    from information_schema.tables
    where table_schema in ('public', 'course_ai', 'assistant_internal', 'document_internal')
      and table_type = 'BASE TABLE'
  ),
  'columnCount', (
    select count(*)::int
    from information_schema.columns
    where table_schema in ('public', 'course_ai', 'assistant_internal', 'document_internal')
  ),
  'policyCount', (
    select count(*)::int
    from pg_policies
    where schemaname in ('public', 'course_ai', 'assistant_internal', 'document_internal')
  ),
  'functionCount', (
    select count(*)::int
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'course_ai', 'assistant_internal', 'document_internal')
  ),
  'keyObjects', jsonb_build_object(
    'document_provenance_projection', exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'get_assistant_document_provenance'),
    'receipt_telemetry_settle', exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'course_ai' and p.proname = 'settle_attempt' and p.pronargs = 11),
    'proposal_kill_switch', exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'course_ai' and p.proname = 'is_ai_action_blocked'),
    'workflow_envelopes', to_regclass('course_ai.workflow_envelopes') is not null,
    'extended_proposals', exists(
      select 1
      from pg_constraint c
      join pg_class t on t.oid = c.conrelid
      join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public'
        and t.relname = 'ai_action_proposals'
        and c.conname = 'ai_action_proposals_kind_valid'
        and pg_get_constraintdef(c.oid) like '%decompose_task%'
        and pg_get_constraintdef(c.oid) like '%create_exam%'
        and pg_get_constraintdef(c.oid) like '%create_subject%'
        and pg_get_constraintdef(c.oid) like '%create_chapter%'
    ),
    'curriculum_proposal_results', exists(
      select 1
      from pg_constraint c
      join pg_class t on t.oid = c.conrelid
      join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public'
        and t.relname = 'ai_action_proposals'
        and c.conname = 'ai_action_proposals_result_valid'
        and pg_get_constraintdef(c.oid) like '%subject%'
        and pg_get_constraintdef(c.oid) like '%chapter%'
    ),
    'documents_schedule_category', exists(
      select 1
      from pg_constraint c
      join pg_class t on t.oid = c.conrelid
      join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public'
        and t.relname = 'documents'
        and c.conname = 'documents_category_valid'
        and pg_get_constraintdef(c.oid) like '%schedule%'
    ),
    'live_owner_privacy_epoch_helper', exists(
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'course_ai' and p.proname = 'get_live_owner_privacy_epoch' and p.pronargs = 0
    ),
    'is_ai_memory_source_revoked_rpc', exists(
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'is_ai_memory_source_revoked' and p.pronargs = 1
    ),
    'apply_detected_student_context_rpc', exists(
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'apply_detected_student_context' and p.pronargs = 6
    ),
    'save_auto_detected_scoped_memory_rpc', exists(
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'save_auto_detected_scoped_memory' and p.pronargs = 6
    ),
    'save_ai_tutor_profile_v2_single_5arg', (
      select count(*) = 1
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'save_ai_tutor_profile_v2' and p.pronargs = 5
    ) and (
      select count(*) = 1
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'save_ai_tutor_profile_v2'
    ),
    'privacy_revocation_state', to_regclass('course_ai.owner_privacy_state') is not null,
    'session_notes_rpc', exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'save_session_notes'),
    'attachable_library_search_rpc', exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'search_attachable_library_documents')
  )
)::text;
rollback;
`;

export function checkSchemaDrift(targetOverride = undefined, rootDir = defaultRoot) {
  const target = resolveLocalTestTarget(targetOverride);
  const disk = listDiskMigrations(rootDir);
  const out = execTargetPsqlSync(target, {
    input: READ_ONLY_CATALOG_SQL,
    flags: ['-XAtq'],
    timeout: 10000,
    minimalEnv: true,
  }).trim();

  const jsonLine = out.split(/\r?\n/).find((line) => line.startsWith('{'));
  if (!jsonLine) {
    throw new Error('Could not read schema catalog summary from local database');
  }
  const catalog = JSON.parse(jsonLine);
  const recordedSet = new Set(catalog.recordedVersions ?? []);
  const diskSet = new Set(disk.map((m) => m.version));

  const missingInLedger = disk.filter((m) => !recordedSet.has(m.version));
  const extraInLedger = (catalog.recordedVersions ?? []).filter((v) => !diskSet.has(v));
  const missingObjects = Object.entries(catalog.keyObjects ?? {})
    .filter(([, present]) => !present)
    .map(([name]) => name);

  return {
    projectId: target.projectId,
    dbContainer: target.dbContainer,
    diskCount: disk.length,
    dbRecordedCount: recordedSet.size,
    latestDiskVersion: disk.at(-1)?.version ?? null,
    latestDbVersion: (catalog.recordedVersions ?? []).at(-1) ?? null,
    catalogSummary: {
      tableCount: catalog.tableCount,
      columnCount: catalog.columnCount,
      policyCount: catalog.policyCount,
      functionCount: catalog.functionCount,
    },
    missingInLedger,
    extraInLedger,
    missingObjects,
    ok: missingInLedger.length === 0 && extraInLedger.length === 0 && missingObjects.length === 0,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = checkSchemaDrift();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

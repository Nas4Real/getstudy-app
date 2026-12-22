import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getPropertyName(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function findPropertyTypeLiteral(typeLiteral, targetName) {
  if (!typeLiteral || !ts.isTypeLiteralNode(typeLiteral)) return null;
  for (const member of typeLiteral.members) {
    if (ts.isPropertySignature(member) && getPropertyName(member.name) === targetName) {
      if (member.type && ts.isTypeLiteralNode(member.type)) {
        return member.type;
      }
      return null;
    }
  }
  return null;
}

function extractRelationColumns(containerNode) {
  const relations = {};
  if (!containerNode) return relations;
  for (const member of containerNode.members) {
    if (!ts.isPropertySignature(member) || !member.type || !ts.isTypeLiteralNode(member.type)) {
      continue;
    }
    const name = getPropertyName(member.name);
    if (!name) continue;
    const rowNode = findPropertyTypeLiteral(member.type, 'Row');
    const columns = [];
    if (rowNode) {
      for (const colMember of rowNode.members) {
        if (!ts.isPropertySignature(colMember)) continue;
        const colName = getPropertyName(colMember.name);
        if (colName) columns.push(colName);
      }
    }
    relations[name] = columns.sort();
  }
  return relations;
}

/**
 * Extracts `public` tables, views -> Row columns, and `public` RPC function names from
 * `supabase/database.types.ts` using the TypeScript AST so custom helper aliases and
 * formatting are preserved safely.
 */
export function parseDatabaseTypesPublicSchema(tsSource) {
  const sourceFile = ts.createSourceFile('database.types.ts', tsSource, ts.ScriptTarget.Latest, true);
  let databaseTypeLiteral = null;

  for (const stmt of sourceFile.statements) {
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === 'Database' && ts.isTypeLiteralNode(stmt.type)) {
      databaseTypeLiteral = stmt.type;
      break;
    }
  }
  if (!databaseTypeLiteral) {
    throw new Error('Could not find exported `type Database = { ... }` in database.types.ts');
  }

  const publicSchema = findPropertyTypeLiteral(databaseTypeLiteral, 'public');
  if (!publicSchema) {
    throw new Error('Could not find `public` schema block inside Database type');
  }

  const tables = extractRelationColumns(findPropertyTypeLiteral(publicSchema, 'Tables'));
  const views = extractRelationColumns(findPropertyTypeLiteral(publicSchema, 'Views'));
  const functionsNode = findPropertyTypeLiteral(publicSchema, 'Functions');

  const functions = new Set();
  if (functionsNode) {
    for (const fnMember of functionsNode.members) {
      if (!ts.isPropertySignature(fnMember)) continue;
      const fnName = getPropertyName(fnMember.name);
      if (fnName) functions.add(fnName);
    }
  }

  return {
    tables,
    views,
    functions: [...functions].sort(),
  };
}

function diffRelations(dbRelations, tsRelations) {
  const missing = [];
  const extra = [];
  const missingColumns = [];
  const extraColumns = [];

  const dbNames = Object.keys(dbRelations).sort();
  const tsNames = Object.keys(tsRelations).sort();
  const dbSet = new Set(dbNames);
  const tsSet = new Set(tsNames);

  for (const name of dbNames) {
    if (!tsSet.has(name)) {
      missing.push(name);
      continue;
    }
    const dbCols = new Set(dbRelations[name]);
    const tsCols = new Set(tsRelations[name]);
    for (const col of dbCols) {
      if (!tsCols.has(col)) missingColumns.push(`${name}.${col}`);
    }
    for (const col of tsCols) {
      if (!dbCols.has(col)) extraColumns.push(`${name}.${col}`);
    }
  }
  for (const name of tsNames) {
    if (!dbSet.has(name)) {
      extra.push(name);
    }
  }

  return {
    count: dbNames.length,
    missing: missing.sort(),
    extra: extra.sort(),
    missingColumns: missingColumns.sort(),
    extraColumns: extraColumns.sort(),
  };
}

/**
 * Compares live database catalog (`tables`, `views`, authenticated-executable `functions`,
 * and `allFunctions` in `public`) against the checked-in `supabase/database.types.ts` AST.
 */
export function compareSchemaWithDatabaseTypes(dbCatalog, tsSource) {
  const parsed = parseDatabaseTypesPublicSchema(tsSource);
  const tableDiff = diffRelations(dbCatalog.tables ?? {}, parsed.tables);
  const viewDiff = diffRelations(dbCatalog.views ?? {}, parsed.views);

  const missingFunctions = [];
  const extraFunctions = [];
  const tsFnSet = new Set(parsed.functions);
  const requiredFns = dbCatalog.functions ?? [];
  const allDbFnSet = new Set(dbCatalog.allFunctions ?? requiredFns);

  for (const fnName of requiredFns) {
    if (!tsFnSet.has(fnName)) {
      missingFunctions.push(fnName);
    }
  }
  for (const fnName of parsed.functions) {
    if (!allDbFnSet.has(fnName)) {
      extraFunctions.push(fnName);
    }
  }

  const ok =
    tableDiff.missing.length === 0 &&
    tableDiff.extra.length === 0 &&
    tableDiff.missingColumns.length === 0 &&
    tableDiff.extraColumns.length === 0 &&
    viewDiff.missing.length === 0 &&
    viewDiff.extra.length === 0 &&
    viewDiff.missingColumns.length === 0 &&
    viewDiff.extraColumns.length === 0 &&
    missingFunctions.length === 0 &&
    extraFunctions.length === 0;

  return {
    ok,
    tableCount: tableDiff.count,
    viewCount: viewDiff.count,
    functionCount: requiredFns.length,
    missingTables: tableDiff.missing,
    extraTables: tableDiff.extra,
    missingColumns: tableDiff.missingColumns,
    extraColumns: tableDiff.extraColumns,
    missingViews: viewDiff.missing,
    extraViews: viewDiff.extra,
    missingViewColumns: viewDiff.missingColumns,
    extraViewColumns: viewDiff.extraColumns,
    missingFunctions: missingFunctions.sort(),
    extraFunctions: extraFunctions.sort(),
  };
}

export function buildReadOnlyPublicCatalogSql() {
  return [
    'BEGIN TRANSACTION READ ONLY;',
    'SET LOCAL statement_timeout = 5000;',
    `SELECT json_build_object(
      'tables', coalesce((
        SELECT json_object_agg(t.table_name, t.cols ORDER BY t.table_name)
        FROM (
          SELECT c.table_name, json_agg(c.column_name ORDER BY c.column_name) AS cols
          FROM information_schema.columns c
          JOIN information_schema.tables tb
            ON tb.table_schema = c.table_schema
           AND tb.table_name = c.table_name
          WHERE c.table_schema = 'public'
            AND tb.table_type = 'BASE TABLE'
          GROUP BY c.table_name
        ) t
      ), '{}'::json),
      'views', coalesce((
        SELECT json_object_agg(v.table_name, v.cols ORDER BY v.table_name)
        FROM (
          SELECT c.table_name, json_agg(c.column_name ORDER BY c.column_name) AS cols
          FROM information_schema.columns c
          JOIN information_schema.tables tb
            ON tb.table_schema = c.table_schema
           AND tb.table_name = c.table_name
          WHERE c.table_schema = 'public'
            AND tb.table_type = 'VIEW'
          GROUP BY c.table_name
        ) v
      ), '{}'::json),
      'functions', coalesce((
        SELECT json_agg(DISTINCT p.proname ORDER BY p.proname)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.prokind = 'f'
          AND p.prorettype <> 'trigger'::regtype
          AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass
              AND d.objid = p.oid
              AND d.deptype = 'e'
          )
      ), '[]'::json),
      'allFunctions', coalesce((
        SELECT json_agg(DISTINCT p.proname ORDER BY p.proname)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.prokind = 'f'
          AND p.prorettype <> 'trigger'::regtype
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass
              AND d.objid = p.oid
              AND d.deptype = 'e'
          )
      ), '[]'::json)
    )::text;`,
    'ROLLBACK;',
  ].join('\n');
}

export function readLivePublicCatalog(target = resolveLocalTestTarget()) {
  const raw = execTargetPsqlSync(target, { input: buildReadOnlyPublicCatalogSql() });
  const jsonLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith('{') && line.endsWith('}'));
  if (!jsonLine) {
    throw new Error('Failed to parse public schema catalog JSON from local database.');
  }
  return JSON.parse(jsonLine);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = resolveLocalTestTarget();
  const typesPath = path.join(defaultRoot, 'supabase', 'database.types.ts');
  const tsSource = readFileSync(typesPath, 'utf8');
  const dbCatalog = readLivePublicCatalog(target);
  const report = compareSchemaWithDatabaseTypes(dbCatalog, tsSource);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

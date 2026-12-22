import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildReadOnlyPublicCatalogSql,
  compareSchemaWithDatabaseTypes,
  parseDatabaseTypesPublicSchema,
} from './check-database-types.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_TYPES = `
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  public: {
    Tables: {
      calendar_events: {
        Row: {
          id: string
          notes: string[]
          notes_version: number
        }
        Insert: { id?: string }
        Update: { id?: string }
        Relationships: []
      }
      documents: {
        Row: {
          id: string
          title: string
        }
        Insert: { id?: string; title: string }
        Update: { title?: string }
        Relationships: []
      }
    }
    Views: {
      library_documents: {
        Row: {
          id: string | null
          title: string | null
        }
        Relationships: []
      }
    }
    Functions: {
      list_document_folder_paths: {
        Args: { p_limit?: number }
        Returns: Json
      }
      save_session_notes: {
        Args: { p_event_id: string; p_expected_version: number; p_notes: string[] }
        Returns: Json
      }
      service_only_helper: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
    }
  }
}

export type CustomMappedHelper = { preserved: true };
`;

test('compareSchemaWithDatabaseTypes passes when public tables, views, columns, and RPCs match while preserving custom mappings', () => {
  const report = compareSchemaWithDatabaseTypes(
    {
      tables: {
        calendar_events: ['id', 'notes', 'notes_version'],
        documents: ['id', 'title'],
      },
      views: {
        library_documents: ['id', 'title'],
      },
      functions: ['list_document_folder_paths', 'save_session_notes'],
      allFunctions: ['list_document_folder_paths', 'save_session_notes', 'service_only_helper'],
    },
    SAMPLE_TYPES,
  );
  assert.equal(report.ok, true);
  assert.equal(report.tableCount, 2);
  assert.equal(report.viewCount, 1);
  assert.equal(report.functionCount, 2);
  assert.deepEqual(report.missingTables, []);
  assert.deepEqual(report.extraTables, []);
  assert.deepEqual(report.missingColumns, []);
  assert.deepEqual(report.extraColumns, []);
  assert.deepEqual(report.missingViews, []);
  assert.deepEqual(report.extraViews, []);
  assert.deepEqual(report.missingViewColumns, []);
  assert.deepEqual(report.extraViewColumns, []);
  assert.deepEqual(report.missingFunctions, []);
  assert.deepEqual(report.extraFunctions, []);
});

test('compareSchemaWithDatabaseTypes fails closed on missing schema field, extra stale column, view drift, or stale RPC', () => {
  const missingColumn = compareSchemaWithDatabaseTypes(
    {
      tables: {
        calendar_events: ['id', 'notes', 'notes_version', 'archived_at'],
        documents: ['id', 'title'],
      },
      views: {
        library_documents: ['id', 'title'],
      },
      functions: ['list_document_folder_paths', 'save_session_notes'],
      allFunctions: ['list_document_folder_paths', 'save_session_notes', 'service_only_helper'],
    },
    SAMPLE_TYPES,
  );
  assert.equal(missingColumn.ok, false);
  assert.deepEqual(missingColumn.missingColumns, ['calendar_events.archived_at']);

  const viewAndStaleRpcDrift = compareSchemaWithDatabaseTypes(
    {
      tables: {
        calendar_events: ['id', 'notes', 'notes_version'],
        documents: ['id', 'title'],
      },
      views: {
        library_documents: ['id', 'title', 'subject_id'],
        event_library_documents: ['event_id', 'document_id'],
      },
      functions: ['list_document_folder_paths', 'save_session_notes'],
      allFunctions: ['list_document_folder_paths', 'save_session_notes'],
    },
    SAMPLE_TYPES,
  );
  assert.equal(viewAndStaleRpcDrift.ok, false);
  assert.deepEqual(viewAndStaleRpcDrift.missingViews, ['event_library_documents']);
  assert.deepEqual(viewAndStaleRpcDrift.missingViewColumns, ['library_documents.subject_id']);
  assert.deepEqual(viewAndStaleRpcDrift.extraFunctions, ['service_only_helper']);
});

test('buildReadOnlyPublicCatalogSql enforces read-only transaction and checked-in database.types.ts parses cleanly', () => {
  const sql = buildReadOnlyPublicCatalogSql();
  assert.match(sql, /^BEGIN TRANSACTION READ ONLY;/i);
  assert.match(sql, /ROLLBACK;\s*$/i);
  assert.match(sql, /pg_proc'::regclass/);
  assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|COMMIT)\b/i);

  const checkedIn = readFileSync(path.join(rootDir, 'supabase', 'database.types.ts'), 'utf8');
  const parsed = parseDatabaseTypesPublicSchema(checkedIn);
  assert.ok(parsed.tables.calendar_events?.includes('notes_version'));
  assert.ok(parsed.tables.event_documents?.includes('document_id'));
  assert.ok(parsed.views.library_documents?.includes('id'));
  assert.ok(parsed.functions.includes('save_session_notes'));
  assert.ok(parsed.functions.includes('search_attachable_library_documents'));
  assert.ok(parsed.functions.includes('list_document_folder_paths'));
});

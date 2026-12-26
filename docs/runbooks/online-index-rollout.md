# Runbook: Online Index Pre-Creation & Expand-First Migration Rollout (`C11`, `H24`, `C46`)

Use this procedure before applying the `72 -> 83` migration delta (`20261223120000`–`20261224140000`) to any populated staging or production database.

## 1. Pre-Migration Worker Drain (`C46`)
- Drain and stop any legacy `scripts/index_pdf.py` workers before applying `20261224130500_pdf_durable_index_leases.sql`, because it enforces durable token-fenced leases on `finish_pdf_index_job`.

## 2. Pre-Create Online Indexes Outside a Transaction (`CONCURRENTLY`)
Because PostgreSQL `CREATE INDEX CONCURRENTLY` cannot run inside a transactional migration and `IF NOT EXISTS` does **not** prove an existing same-name index has the right columns, method, or predicate:

1. Ensure `pg_trgm` exists (`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;`).
2. Run each `CREATE INDEX CONCURRENTLY IF NOT EXISTS` statement outside a transaction with `lock_timeout = '2s'` on the **9 pre-existing-table indexes**:
   - `course_ai.course_ai_ledger_stale_sweep_idx` on `course_ai.ledger_attempts (dispatch_state, updated_at) WHERE dispatch_state IN ('reserved', 'sending', 'uncertain_quarantined')`
   - `document_internal.worker_heartbeats_last_heartbeat_idx` on `document_internal.worker_heartbeats (last_heartbeat_at)`
   - `public.tasks_owner_completed_due_idx` on `public.tasks (owner_id, completed, due_date, id)`
   - `public.flashcards_owner_subject_due_idx` on `public.flashcards (owner_id, subject_id, next_review_date, id)`
   - `course_ai.course_ai_runs_admitted_at_idx` on `course_ai.runs (admitted_at DESC)`
   - `flashcard_internal.review_receipts_session_idx` on `flashcard_internal.review_receipts (session_id)`
   - `course_ai.scoped_prefs_owner_source_idx` on `course_ai.scoped_preferences (owner_id, source_key_hash)`
   - `public.documents_title_trgm_idx` on `public.documents USING gin (lower(title) extensions.gin_trgm_ops)`
   - `public.documents_file_name_trgm_idx` on `public.documents USING gin (lower(file_name) extensions.gin_trgm_ops)`
   *(The remaining 2 indexes — `active_index_leases_owner_idx` and `active_index_leases_expires_idx` — live on the new empty table `document_internal.active_index_leases` created by migration `20261224130500` in Step 3.)*
3. **Mandatory Full-Definition Verification BEFORE applying migrations / dropping retired indexes:**
   Run against the **exact remote database URL** (requiring `sslmode=require`, never falling back to local Docker):
   ```bash
   GETSTUDY_ONLINE_INDEX_DATABASE_URL="postgresql://.../?sslmode=require" \
     node scripts/verify-online-indexes.mjs --remote --pre-drop
   ```
   Confirm the JSON output prints the expected `target.host` (`mode: "remote-psql"`), `ok: true`, `checkedExpected: 9`, `invalidGlobalCount: 0`, and `failures: []`. It verifies for every index:
   - exact schema, table, and index name;
   - exact access method (`btree` / `gin`) and `indisunique = false`;
   - exact normalized key/expression order, direction (`DESC`), and opclass (`gin_trgm_ops`);
   - exact normalized partial `WHERE` predicate;
   - `pg_index.indisvalid = true` AND `pg_index.indisready = true`.
   If any same-name index fails definition or validity verification, drop the broken index with `DROP INDEX CONCURRENTLY` and recreate it before proceeding.

## 3. Apply Transactional Migrations (`72 -> 83`) & Post-Drop Verification
1. Apply migrations `20261223120000` through `20261224140000`. Existing `CREATE INDEX IF NOT EXISTS` statements become no-ops, `20261224130500` creates `document_internal.active_index_leases` + its 2 indexes, and `20261224133000` drops `public.flashcards_owner_subject_idx` only after `flashcards_owner_subject_due_idx` is verified valid.
2. Run post-migration verification against the exact remote database URL:
   ```bash
   GETSTUDY_ONLINE_INDEX_DATABASE_URL="postgresql://.../?sslmode=require" \
     node scripts/verify-online-indexes.mjs --remote
   ```
   Confirm `ok: true`, `mode: "post-migration"`, `checkedExpected: 11`, `checkedRetired: 1`, `invalidGlobalCount: 0`, `failures: []`.

## 4. Compatibility & Rollback Verification Matrix
Staging must pass all four matrix cells before production promotion:
1. `Old App (3f21272)` + `72 migrations` (baseline)
2. `Old App (3f21272)` + `83 migrations` (actual runtime backward compatibility during expand window — locally rehearsed with 0 page/API errors across all workspace tabs and 7 core RPCs)
3. `New App (RC)` + `83 migrations` (release candidate acceptance)
4. `Rolled-back App (3f21272)` + `83 migrations` (Vercel rollback simulation; never run destructive down-migrations; keep updated leased PDF workers or pause legacy unleased workers)

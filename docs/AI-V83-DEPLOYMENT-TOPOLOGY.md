# GetStudy AI V8.3 — Physical Deployment Topology, Dependency Pinning & Backup/Restore Runbook

> **Release Posture:** **Production AI `NO_GO`** until Stage PBQ (blind protected holdout, hosted staging security & restore drills, legal/privacy signoff, and Owner MFA `aal2` + four-eyes `Beta GO`) passes. This document defines the concrete physical execution boundaries implemented locally in Sprints 1–6 (`T6.3`, V8.3 §09.1, §10, `F08`, `F56`, `F59`, `F64`, `F76`).

## 1. Physical Execution Boundaries

| Plane | Host / Runtime | Allowed Work | Forbidden Work |
|---|---|---|---|
| **Web / Browser** | Next.js 16.4.6 (`vercel.json` pinned to `regions: ["cdg1"]`) | Authenticated session admission, short Postgres RPC reads/writes (`<= 3s` timeout), resumable SSE streaming (`20s` bounded HTTP lifetime + `Last-Event-ID`/`?after=seq` + `: heartbeat`), static/UI rendering (`LatexMath` KaTeX `trust: false`, `maxExpand: 100`). | Never runs PDFium/Tesseract OCR, never runs SymPy/SciPy, never executes unbounded LLM retries or long-lived worker loops, never bundles server-only AI runtime modules (`scripts/test-ai-containment.mjs`). |
| **Database & Storage** | Supabase PostgreSQL (`pgvector 0.8.2` pinned on `0.8.x`) + private `study-documents` bucket | Authoritative canonical evidence, workflow envelopes (`course_ai.workflow_envelopes`), durable run state (`course_ai.runs` / `run_jobs`), privacy revocation epochs & opaque tombstones (`course_ai.owner_privacy_state`, `revoked_*`), `FORCE ROW LEVEL SECURITY`, `SECURITY DEFINER set search_path = ''`. | Zero session-level `pg_advisory_lock` calls (strictly transaction-scoped `pg_advisory_xact_lock` only for Supavisor transaction-mode pooler safety). Zero private response cache. |
| **Trusted Worker Supervisor** | Off-Vercel container (`scripts/pdf-indexer.Dockerfile`, `USER 65532:65532`) + `scripts/ai-run-worker.mjs` | Lease-fenced PGMQ / job claims, EXIF upright orientation normalization (`normalize_image_orientation_upright`), `<10 MB` staged vector/passage batching (`batch_staged_payloads`), gated Vision Page-Index hooks, ack-only-after-commit publication. | Never holds DB locks across external HTTP/model/parser calls; never serves student HTTP directly. |
| **Isolated Scientific Sandbox** | Dedicated non-root networkless container (`scripts/scientific-sandbox.Dockerfile`, `USER 65534:65534`) | Strictly typed JSON math/ODE/domain/unit/numerical verification via zero-`eval`/zero-`sympify` Python AST whitelist (`scripts/scientific_sandbox.py`). Invoked with `--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --cpus 1`. | Zero network access, zero filesystem writes, zero DB/API/OpenRouter secrets, zero arbitrary code execution. Outage/timeout always fails closed to `inconclusive`/`timeout` (never fake `passed`). |

## 2. Vercel Route Limits & Serverless Discipline

- `vercel.json` pins deployment region to `["cdg1"]` (Paris, co-located with Supabase `eu-west-3`).
- Short admission & control routes (`/api/assistant/runs`, `/cancel`, `/proposals`, `/preferences`, `/api/admin/ai/**`) enforce `AbortSignal.timeout(3000)` on RPCs and strict `Cache-Control: private, no-store`.
- Resumable SSE route (`/api/assistant/runs/[runId]/events`) enforces `AbortSignal.timeout(20000)` with `Cache-Control: private, no-store, no-transform`, `X-Accel-Buffering: no`, periodic `: heartbeat` comments, and zero open DB connections between bounded polls — Vercel disconnects trigger clean client resume via `Last-Event-ID` or `?after=seq` with **0 new inference dispatches**.
- Preview environments map strictly to `staging` (never `production`) via `resolveLiveTutorEnvironment` (`T1.6` / `BUG-08`).

## 3. Dependency Pinning & Supply-Chain Controls

- **Node / Next.js:** Locked in `package-lock.json` (`npm ci --ignore-scripts --no-audit` in `.github/workflows/ci.yml`); `npm audit --audit-level=high` enforced in CI.
- **Docker Base Images:** Both `scripts/pdf-indexer.Dockerfile` and `scripts/scientific-sandbox.Dockerfile` pin exact immutable digest `python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7`.
- **Python Wheels (`--only-binary=:all: --no-deps --require-hashes`, `linux/amd64` CPython 3.13):**
  - `scripts/pdf-indexer-requirements.txt`: platform-specific SHA-256 hashed lockfile (`pillow==13.0.0` `cp312`/`cp313` `manylinux_x86_64`, `pypdfium2==5.5.0`).
  - `scripts/pdf-semantic-requirements.txt`: pinned offline E5 revision `614241f622f53c4eeff9890bdc4f31cfecc418b3` (`HF_HUB_OFFLINE=1`).
  - `scripts/scientific-sandbox-requirements.txt`: platform-specific transitive SHA-256 hashed lockfile (`flexcache==0.3`, `flexparser==0.4`, `mpmath==1.3.0`, `numpy==2.2.6`, `Pint==0.24.4`, `platformdirs==4.15.1`, `scipy==1.15.3`, `sympy==1.14.0`, `typing_extensions==4.16.0`).
  - **Clean Rebuild & Tamper Verification (`L2`, 21 Dec 2026):** Both images rebuilt cleanly with `--platform=linux/amd64` and `--require-hashes`, reproduced exact `pip freeze` parity and non-root UIDs (`65532` / `65534`), rejected a mutated SHA-256 hash (`EXIT=1`, `THESE PACKAGES DO NOT MATCH THE HASHES`), and passed all offline `--network none` worker suites (`46/46` `test_index_pdf`, `6/6` `test_scientific_sandbox`, `11/11` `workers/course_text`, `2/2` `test-ai-fixture-parser.mjs`) before tag promotion.
- **Supavisor Compatibility:** Verified `0` session-level `pg_advisory_lock(` calls across `supabase/migrations/` (only transaction-scoped `pg_advisory_xact_lock(` is used).

## 4. Separate Off-Host DB + Storage Backup & Restore Runbook (`F63`)

1. **Independent Backups:** Back up PostgreSQL (WAL/PITR + logical snapshots) and private `study-documents` Storage objects **separately**, alongside an off-host append-only deletion-denial journal (`scripts/ai-journal.mjs`) whose SHA-256 checkpoint pin is stored outside the restored database.
2. **Pre-Serve Restore Gate (Fail-Closed):**
   - Keep `course_ai.emergency_controls` (`global_ai_disabled = true`, `external_inference_disabled = true`) closed until restore reconciliation succeeds.
   - Import the trusted off-host retirement journal into `course_ai.retirements`, set `course_ai.expected_journal_sha256` to the detached pin, and run `course_ai.reconcile_retirements()`.
   - Run `course_ai.reconcile_privacy_tombstones()` to guarantee `0` resurrected `scoped_preferences` or `ai_tutor_preferences` rows contradicting `revoked_memory_events`, `revoked_memory_sources`, `revoked_preference_keys`, or `owner_privacy_state.memory_enabled = false`.
   - If `reconcile_retirements()` returns `false` (restored bucket still contains a retired file version), keep access closed, remove/reconcile the object via the Storage API (never mutating managed Storage tables directly), and repeat until both `reconcile_retirements()` and `reconcile_privacy_tombstones()` return `true`.
3. **Automated Local Rehearsal (`J2`):** Verified locally across two independent Postgres connections via `node --test scripts/test-ai-recovery-local.mjs` (`scripts/ai-recovery-drill.sql`) and `supabase/tests/database/course_ai_retention.test.sql` (`48/48` pgTAP assertions).
   - **Measured Local Recovery Duration (21 Dec 2026):** `~874 ms` wall-clock end-to-end across both rolled-back transactions on local Docker Postgres 17.11 (synthetic fixture only; does not represent hosted multi-GB PITR/RTO).
   - **Verified Behaviors:**
     - Detached storage-retirement journal blocks stale checkpoints, fences resurrected document versions, purges `sources`/`runs`/`run_jobs`/`pages`, and passes repeat reconciliation.
     - `course_ai.reconcile_privacy_tombstones()` purges resurrected revoked/disabled preferences while preserving eligible active preferences, restored `calendar_events.notes`, and `event_documents` attachments.
     - **Account Deletion Sequence:** Because `document_internal.require_file_removed()` blocks deleting `public.documents` while Storage objects remain and `documents_owner_id_fkey` is `ON DELETE RESTRICT`, full account deletion MUST run in order: (1) delete the user's objects in `study-documents` via the Storage API, (2) delete `public.documents` for the user, (3) delete the `auth.users` row (cascading notes, attachments, flashcards, tutor preferences, privacy state, and sessions). Verified `0` readable rows and `null` export afterward.
     - **Worker Crash, Lease Expiry & Duplicate Delivery:** Rehearsed PDF index lease expiry (`attempt 1` blocked from `renew_pdf_index_job` and `finish_pdf_index_job` after `attempt 2` reclaims), post-commit crash duplicate settlement/claim/reserve (zero double-charge; `already_settled` / `already_dispatched` / `idempotent: true`), and pre-commit crash transition (`uncertain_quarantined` quarantining the endpoint and returning `requires_reconciliation` on duplicate settle).
   - **Unresolved Manual Steps & Rollback Instructions:**
     - Hosted Supabase PITR/restore timing (RTO/RPO) and off-host Storage bucket reconciliation via the Storage API remain **manual operator steps** (never run `DELETE FROM storage.objects` in production SQL).
     - **Rollback if a restore or worker release fails:** Keep `global_ai_disabled = true` and `external_inference_disabled = true` in `course_ai.emergency_controls`, keep quarantined endpoints in `approval_status = 'quarantined'` until `course_ai.admin_reconcile_attempt()` settles all `uncertain_quarantined` rows, revert the worker image to the last verified pinned digest, and do not re-open serving until both `reconcile_retirements()` and `reconcile_privacy_tombstones()` return `true`.

## 5. Retrieval Modes, Holdout Provenance & Unresolved Release Criteria (`F1–F3`)

> **Production Hold Unchanged:** Local retrieval improvements and synthetic holdout checks **never** authorize production inference or paid spend. `goNoGo` remains **`NO_GO`** until all manual PBQ gates are satisfied.

### Measured Local Retrieval Baselines (20 Dec 2026)

- **Pinned Local Encoder:** `intfloat/multilingual-e5-small` (`revision: 614241f622f53c4eeff9890bdc4f31cfecc418b3`, `384d`, offline `--network none`, `HF_HUB_OFFLINE=1`).
- **Frozen Dev Suite (`scripts/ai-l2-dev-corpus.json`, 30 synthetic queries, `split: dev_synthetic`, `locked_holdout: false`):**
  - `lexical_only`: **30 / 30** passed (`21/21` answerable, `6/6` negatives rejected, `3/3` ambiguous clarified, `0` wrong pages).
  - `hybrid` (post-`F2` exact lexical dominance + `maxDenseDropFromTop: 0.025`): **28 / 30** passed (`21/21` answerable with `0` wrong pages, `3/3` ambiguous clarified, `4/6` negatives rejected; `neg-gravitation-lunaire` and `neg-quantique` remain documented dense near-miss false positives relying on downstream verifier abstention).
- **Paraphrase Diagnostic (`scripts/ai-l2-paraphrases.json`, 8 answerable + 2 negatives):**
  - `lexical_only`: **0 / 8** answerable, **2 / 2** negatives rejected (`0` false positives, `0` wrong pages).
  - `hybrid` (before `F2`): **4 / 8** answerable, **2 / 2** negatives rejected, **4** wrong-page citations.
  - `hybrid` (after `F2`): **6 / 8** answerable, **2 / 2** negatives rejected (`0` false positives), **2** wrong-page citations (`para-ohm` and `para-taf` remain honest E5-small semantic misses — intentionally not overfit).
  - `encoder_unavailable`: explicitly reported as `status: "untested"`, `report: null` (never treated as a passing hybrid check).

### Holdout Provenance & Unresolved Release Criteria

- **Current Local Split:** All in-repo corpora (`scripts/ai-l2-dev-corpus.json`, `scripts/ai-l2-paraphrases.json`, `scripts/fixtures/science-pilot/`) are synthetic development fixtures (`locked_holdout: false`). Automated checks enforce zero question-digest overlap between dev examples and protected holdout cases, zero unsupported answers marked verified, zero external requests while `external_inference_disabled = true`, and single-settlement guarantees under `503`/`504`/abort (`scripts/test-ai-publication-gate.mjs`, `scripts/test-ai-openrouter.mjs`).
- **Unresolved Release Criteria (Still `BLOCKED` / `UNKNOWN`):**
  1. **Blind Protected Holdout (`Stage PBQ`):** Real anonymized/consented student-curriculum holdout corpus stored outside the repository with independent human grading of citation support, abstention calibration, and cost per accepted answer.
  2. **Hosted Latency & Load:** Real-user p95 latency and concurrent capacity on hosted Vercel + Supabase + off-host semantic encoder.
  3. **Live Provider Approval & Spend Governance:** Owner MFA (`aal2`) + four-eyes sign-off on approved ZDR endpoints, monthly spending caps, and legal/privacy retention review.


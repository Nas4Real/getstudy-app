# GetStudy AI V8.3 — Physical Deployment Topology, Dependency Pinning & Backup/Restore Runbook

> **Release Posture:** **Production AI `NO_GO`** until Stage PBQ (blind protected holdout, hosted staging security & restore drills, legal/privacy signoff, and Owner MFA `aal2` + four-eyes `Beta GO`) passes. This document defines the concrete physical execution boundaries implemented locally in Sprints 1–6 (`T6.3`, V8.3 §09.1, §10, `F08`, `F56`, `F59`, `F64`, `F76`).

## 1. Physical Execution Boundaries

| Plane | Host / Runtime | Allowed Work | Forbidden Work |
|---|---|---|---|
| **Web / Browser** | Next.js 16.4.6 (`vercel.json` pinned to `regions: ["lhr1"]`) | Authenticated session admission, short Postgres RPC reads/writes (`<= 3s` timeout), resumable SSE streaming (`20s` bounded HTTP lifetime + `Last-Event-ID`/`?after=seq` + `: heartbeat`), static/UI rendering (`LatexMath` KaTeX `trust: false`, `maxExpand: 100`). | Never runs PDFium/Tesseract OCR, never runs SymPy/SciPy, never executes unbounded LLM retries or long-lived worker loops, never bundles server-only AI runtime modules (`scripts/test-ai-containment.mjs`). |
| **Database & Storage** | Supabase PostgreSQL (`pgvector 0.8.2` pinned on `0.8.x`) + private `study-documents` bucket | Authoritative canonical evidence, workflow envelopes (`course_ai.workflow_envelopes`), durable run state (`course_ai.runs` / `run_jobs`), privacy revocation epochs & opaque tombstones (`course_ai.owner_privacy_state`, `revoked_*`), `FORCE ROW LEVEL SECURITY`, `SECURITY DEFINER set search_path = ''`. | Zero session-level `pg_advisory_lock` calls (strictly transaction-scoped `pg_advisory_xact_lock` only for Supavisor transaction-mode pooler safety). Zero private response cache. |
| **Trusted Worker Supervisor** | Off-Vercel container (`scripts/pdf-indexer.Dockerfile`, `USER 65532:65532`) + `scripts/ai-run-worker.mjs` | Lease-fenced PGMQ / job claims, EXIF upright orientation normalization (`normalize_image_orientation_upright`), `<10 MB` staged vector/passage batching (`batch_staged_payloads`), gated Vision Page-Index hooks, ack-only-after-commit publication. | Never holds DB locks across external HTTP/model/parser calls; never serves student HTTP directly. |
| **Isolated Scientific Sandbox** | Dedicated non-root networkless container (`scripts/scientific-sandbox.Dockerfile`, `USER 65534:65534`) | Strictly typed JSON math/ODE/domain/unit/numerical verification via zero-`eval`/zero-`sympify` Python AST whitelist (`scripts/scientific_sandbox.py`). Invoked with `--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --cpus 1`. | Zero network access, zero filesystem writes, zero DB/API/OpenRouter secrets, zero arbitrary code execution. Outage/timeout always fails closed to `inconclusive`/`timeout` (never fake `passed`). |

## 2. Vercel Route Limits & Serverless Discipline

- `vercel.json` pins deployment region to `["lhr1"]` (London / EU-adjacent).
- Short admission & control routes (`/api/assistant/runs`, `/cancel`, `/proposals`, `/preferences`, `/api/admin/ai/**`) enforce `AbortSignal.timeout(3000)` on RPCs and strict `Cache-Control: private, no-store`.
- Resumable SSE route (`/api/assistant/runs/[runId]/events`) enforces `AbortSignal.timeout(20000)` with `Cache-Control: private, no-store, no-transform`, `X-Accel-Buffering: no`, periodic `: heartbeat` comments, and zero open DB connections between bounded polls — Vercel disconnects trigger clean client resume via `Last-Event-ID` or `?after=seq` with **0 new inference dispatches**.
- Preview environments map strictly to `staging` (never `production`) via `resolveLiveTutorEnvironment` (`T1.6` / `BUG-08`).

## 3. Dependency Pinning & Supply-Chain Controls

- **Node / Next.js:** Locked in `package-lock.json` (`npm ci --ignore-scripts --no-audit` in `.github/workflows/ci.yml`); `npm audit --audit-level=high` enforced in CI.
- **Docker Base Images:** Both `scripts/pdf-indexer.Dockerfile` and `scripts/scientific-sandbox.Dockerfile` pin exact immutable digest `python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7`.
- **Python Wheels (`--only-binary=:all:`):**
  - `scripts/pdf-indexer-requirements.txt`: `pypdfium2==5.5.0`, `Pillow==13.0.0`.
  - `scripts/pdf-semantic-requirements.txt`: pinned offline E5 revision `614241f622f53c4eeff9890bdc4f31cfecc418b3` (`HF_HUB_OFFLINE=1`).
  - `scripts/scientific-sandbox-requirements.txt`: `sympy==1.14.0`, `mpmath==1.3.0`, `numpy==2.2.6`, `scipy==1.15.3`, `pint==0.24.4`.
- **Supavisor Compatibility:** Verified `0` session-level `pg_advisory_lock(` calls across `supabase/migrations/` (only transaction-scoped `pg_advisory_xact_lock(` is used).

## 4. Separate Off-Host DB + Storage Backup & Restore Runbook (`F63`)

1. **Independent Backups:** Back up PostgreSQL (WAL/PITR + logical snapshots) and private `study-documents` Storage objects **separately**, alongside an off-host append-only deletion-denial journal (`scripts/ai-journal.mjs`) whose SHA-256 checkpoint pin is stored outside the restored database.
2. **Pre-Serve Restore Gate (Fail-Closed):**
   - Keep `course_ai.emergency_controls` (`global_ai_disabled = true`, `external_inference_disabled = true`) closed until restore reconciliation succeeds.
   - Import the trusted off-host retirement journal into `course_ai.retirements`, set `course_ai.expected_journal_sha256` to the detached pin, and run `course_ai.reconcile_retirements()`.
   - Run `course_ai.reconcile_privacy_tombstones()` to guarantee `0` resurrected `scoped_preferences` or `ai_tutor_preferences` rows contradicting `revoked_memory_events`, `revoked_memory_sources`, `revoked_preference_keys`, or `owner_privacy_state.memory_enabled = false`.
   - If `reconcile_retirements()` returns `false` (restored bucket still contains a retired file version), keep access closed, remove/reconcile the object via the Storage API (never mutating managed Storage tables directly), and repeat until both `reconcile_retirements()` and `reconcile_privacy_tombstones()` return `true`.
3. **Automated Local Rehearsal:** Verified locally across two independent Postgres connections via `node --test scripts/test-ai-recovery-local.mjs` (`scripts/ai-recovery-drill.sql`) and `supabase/tests/database/course_ai_retention.test.sql`.

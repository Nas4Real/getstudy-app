# Design: GetStudy (Student Workspace & Course-Grounded AI Tutor)

> **Method:** Composed using the `proyecto26/system-design-skills` reasoning loop (`system-design`, `requirements-scoping`, `back-of-the-envelope`, `api-design`, `data-storage`, `caching`, `messaging-streaming`, `task-scheduling`, `resilience-failure`, `observability`, `scaling-evolution`, and `architecture-diagram`), grounded in direct inspection of the local GetStudy codebase (`src/`, 83 migrations in `supabase/migrations/`, `scripts/`, `vercel.json`, `PERF.md`, `docs/ARCHITECTURE.md`).
> **Visual Diagram:** [getstudy-architecture.html](getstudy-architecture.html) (self-contained dark-theme HTML + SVG with PNG/PDF export).
> **Release Posture:** Production AI remains `NO_GO` until hosted staging verification, reconciliation scheduling, and worker redundancy gates pass. Hosted production latency and RTO remain **UNKNOWN** until measured off-localhost.

---

## 1. Problem & Scope

### Functional Requirements (In Scope)
1. **Private student workspace:** Email/password auth, subjects, chapters, tasks + ordered subtasks, calendar/exams, spaced-repetition flashcards, in-app notifications, and private PDF/image document folders — strictly isolated per account (`owner_id = auth.uid()`).
2. **Document indexing pipeline:** Uploaded PDFs and images are asynchronously extracted (PyPDFium2 + Tesseract OCR), optionally embedded (`intfloat/multilingual-e5-small`, 384d), and published as searchable passages + page geometry manifests.
3. **Course-grounded AI tutor (`/api/assistant/ask`):** Hybrid lexical + dense retrieval over a student's own documents, atomic pre-dispatch financial ledger reservation/settlement, ZDR OpenRouter inference, academic citation verification, and optional progress/citation SSE delivery.
4. **Operational & privacy controls:** Zero-PII structured telemetry, daily 30-day retention pruning, durable ledger reconciliation, emergency AI kill switches, and fail-closed restore reconciliation against an off-host deletion-denial journal.

### Non-Functional Constraints
- **Isolation & Privacy (Load-Bearing #1):** Zero cross-account disclosure; private answers are never cached; access, session liveness, document version, and privacy epoch are re-verified before disclosure (Fence 1) and before release (Fence 2).
- **Exact Financial Accounting (Load-Bearing #2):** Zero unbudgeted LLM spend or double-billing; cold-miss reservation in BigInt micro-USD before any external network call; uncertain outcomes fail closed and quarantine holds until reconciled.
- **Latency Budgets:** Workspace reads `<300 ms` p95; `/api/assistant/ask` search `<=8 s`, generated tutor turn `<=15 s` genuine monotonic deadline (`performance.now()`, `maxDuration = 30 s`, reserving `2.5 s` for settle/verify, paired with `22 s` coordinated client wait + opt-in SSE progress); embedding lookup `<=500 ms` local / `<=1500 ms` remote before lexical fallback.
- **Availability Target (Proposed):** `99.9%` (`8.77 h/yr` downtime budget) for core manual Workspace; graceful degradation for AI (workspace stays 100% live if LLM, embeddings, or ledger fail).

### Out of Scope
- Shared classrooms, teacher/collaborative editing, multi-user document sharing, Google Drive sync, and the paused `/admin` dashboard operational wiring (`H1–I3`).
- Real-time chat/WebSockets, multi-region active-active writes, and premature database sharding.

---

## 2. Scale Estimates (`botec.py` Verified)

Because production traffic is **UNKNOWN**, estimates are anchored to three explicit tiers (**1K Beta / 10K Growth / 50K Scale**) and checked with `botec.py`.

### Explicit Assumptions
- **Workspace reads/writes:** `30` requests / DAU / day.
- **AI `/ask` turns:** `10` / DAU / day (`5` generated tutor turns, `5` greetings/workspace/lexical turns; `70%` invoke query embedding).
- **PDF uploads:** `0.25` / DAU / day (`2 MB` raw PDF, `15` pages, `45` passages, `~180 KB` Postgres footprint per PDF including `vector(384)` + GIN/B-tree overhead).
- **Peak multipliers:** `5×` daily evening peak; **`15×` exam-eve burst** (matching `load-fairness.ts` 10×–25× spike model).
- **Per-worker ceilings:** `1` PDF worker ≈ `0.04` OCR PDFs/s (`~25 s`/PDF); global ledger mutex `(7151221, 1)` ≈ `180` RPCs/s (`60` generated turns/s measured locally in `PERF.md`).

### Sizing Table

| Workload | Formula | 1,000 DAU | 10,000 DAU | 50,000 DAU | What the Number Forces |
|---|---|---:|---:|---:|---|
| **Workspace DB QPS** (avg / 5× / 15×) | `DAU × 30 / 86,400` | `0.4 / 1.7 / 5.2` | `3.5 / 17.4 / 52` | `17.4 / 87 / 260` | Single vertically scaled Supabase Postgres handles all 3 tiers (`<1k` RDBMS QPS). |
| **Generated Tutor Turns/s** (avg / 5× / 15×) | `DAU × 5 / 86,400` | `0.06 / 0.3 / 0.9` | `0.6 / 2.9 / 8.7` | `2.9 / 14.5 / 43.4` | Approaches `60` turns/s local mutex ceiling only at **50K DAU exam spike**. |
| **Ledger Mutex RPCs/s** (5× / 15×) | `3 × generated turns/s` | `0.9 / 2.6` | `8.7 / 26.0` | `43.4 / 130.2` | Single global mutex is safe through 10K DAU; watch `reserveMs` p95 above 25 turns/s. |
| **Embedding RPS** (5× / 15×) | `0.7 × AI /ask QPS` | `0.4 / 1.2` | `4.1 / 12.2` | `20.3 / 60.8` | **Requires hosted ONNX `embedding_server_v2.py` (`>=2` replicas, dual queues); legacy rollback `serve_embeddings.py` (`BoundedSemaphore(8)`) saturates at 10K DAU bursts.** |
| **PDF Indexing Workers Needed (15×)** | `botec.py --server-qps 0.04` | **`1`** (run `2` for HA) | **`11`** (at 15× burst; `4` at 5×) | **`54`** (at 15× burst; `18` at 5×) | **Must autoscale worker pool on queue depth + oldest-job age.** |
| **Raw PDF Storage (1 yr)** | `botec.py --obj-bytes 2e6` | **`182.5 GB`** (`500 MB/d`) | **`1.8 TB`** (`5.0 GB/d`) | **`9.1 TB`** (`25.0 GB/d`) | Object storage + per-owner SHA-256 dedup (`index-dedup-cache.ts`) needed by 10K DAU. |
| **Passage DB Storage (1 yr)** | `PDFs × 180 KB` | `16.4 GB` | `164 GB` | `821 GB` | Fits single Postgres through 10K–50K DAU; partition/tier beyond `1 TB`. |
| **Peak PDF Ingest Bandwidth (15×)** | `botec.py` | `86.8 KB/s` | `868.1 KB/s` | `4.3 MB/s` | Trivial for managed object storage; no custom ingest proxy needed. |

---

## 3. API (Concrete Entry Points)

| Endpoint | Method & Auth | Request / Pagination / Idempotency | Response & Error Contract |
|---|---|---|---|
| `/api/assistant/ask` | `POST` · Cookie session + Same-Origin CSRF | JSON `<= 16 KiB` (`16_384 B`, exact UTF-8 serialized measurement via `ask-client-contract.ts`): `{ question, mode: 'auto'\|..., documentId?, chapterId?, history?, clientRequestId? }` + immutable `Idempotency-Key` header (`^[A-Za-z0-9._:-]{8,128}$`). `Accept: text/event-stream` opts into conversation-scoped stage/citation SSE. | `200` JSON or SSE (`stage` → `citations` → `answer`), `Cache-Control: private, no-store`, `X-Request-Id`. Errors: `400`, `401`, `413`, `415`, `422` (`idempotency_payload_mismatch`, strictly non-retryable), `429` (`Retry-After`), `503`, `504`. |
| `/api/ops/reconcile-ai-ledger` | `GET`/`POST` · Constant-time `Bearer $CRON_SECRET` (`>=16` chars) | Query: `?staleSendingSeconds=45&staleReservedSeconds=90`. Loops up to `10` batches (`50` rows/batch) within `45 s` monotonic wall budget (`reconcile-runner.ts`). Overlap-guarded by `pg_try_advisory_xact_lock(7151221, 2)`. | `200` `{ ok, outcome, skippedBusy, batchesExecuted, releasedReservedCount, quarantinedSendingCount, hasMore, uncertainCount, overdueUncertainCount, oldestUncertainAgeSeconds }`; fails closed `404` on auth mismatch. |
| `/api/cron/prune-telemetry` | `GET` · Constant-time `Bearer $CRON_SECRET` | Persisted round-robin cursor across 7 tables (`5,000` rows/step, `45 s` budget, `12 s` guard, max `21` steps) so tail tables never starve. | `200` `{ ok, startIndex, nextCursor, stepsExecuted, budgetExhausted, hasMore, totalDeleted }`; `404` on auth mismatch. |
| `/api/healthz` | `GET` · Optional `Bearer $HEALTHZ_TOKEN` | 5-second in-isolate singleflight cache around `healthz_ping` RPC (`3 s` timeout) to prevent DB pool DoS. | `200`/`503` `{ ok, db: 'up'\|'down', latencyMs }`, `Cache-Control: no-store`. |
| Direct Supabase RPCs (Browser → PostgREST) | Cookie JWT + `FORCE RLS` | Keyset pagination (`(created_at, id)` / `(preferred, created_at, id)` / `(full_path, id)`) on documents, flashcards, folders; bounded `offset <= 5000` on chapters. | Typed RPCs verified against live catalog in CI (`check-database-types.mjs`). |

---

## 4. High-Level Design

See [getstudy-architecture.html](getstudy-architecture.html) for the full visual topology (regions, numbered request paths, async/fallback dashed paths, and trust boundaries).

Every component and the specific requirement/number it earns its place on:
1. **Next.js App Router + `src/proxy.ts` (Vercel `cdg1`):** Serves SSR/CSR UI, injects per-request CSP nonces, verifies JWT claims locally (`getClaims()`, zero Auth RTT) on private routes, and enforces `Cache-Control: private, no-store`.
2. **Next.js API Route Handlers (`/api/assistant/ask`, `/api/ops/*`, `/api/cron/*`, `/api/healthz`):** Holds provider secrets (`OPENROUTER_API_KEY`, `SERVICE_ROLE_KEY`) off the browser and enforces monotonic deadlines, CSRF, idempotency, and Fence 1 / Fence 2 authorization.
3. **Supabase Auth (`GoTrue`):** Manages email/password accounts, PKCE cookie sessions, and authoritative `auth.sessions` rows checked by `live_account_actor()`.
4. **Supabase PostgreSQL 17 + `pgvector 0.8.x` (`eu-west-3`):** Authoritative transactional store for curriculum, tasks, flashcards, `document_pdf_passages`, and the exact-accounting `course_ai` ledger (`FORCE RLS`, `pg_advisory_xact_lock`).
5. **PGMQ (`getstudy_pdf_index`) + `active_index_leases`:** Decouples 15–45 s PDF OCR/embedding jobs from HTTP upload latency; provides 180 s token-fenced leases (900 s max cap), 3 retries, and archive DLQ.
6. **Supabase Storage (`study-documents`):** Private blob store for `2 MB` average raw PDFs (`182 GB–9.1 TB/yr`), keeping large binaries out of Postgres WAL.
7. **Off-Vercel PDF Indexer (`scripts/index_pdf.py`):** Runs native PyPDFium2 + Tesseract OCR inside non-root (`65532:65532`) hash-pinned containers with background lease/heartbeat threads; never runs on Vercel serverless.
8. **Off-Vercel Query Embedding Service (`scripts/embedding_server_v2.py` primary / `scripts/serve_embeddings.py` rollback):** Primary ONNX Runtime service (`scripts/embeddings-onnx.Dockerfile`) exposes `GET /healthz`, deadline propagation, dual token-budgeted interactive/background queues with background preemption, and model artifact verification; legacy PyTorch `serve_embeddings.py` (`HTTP/1.0`, `BoundedSemaphore(8)`) is retained strictly as an untouched rollback option. Degrades cleanly to lexical FTS when busy/down.
9. **Isolated Scientific Sandbox (`scripts/scientific_sandbox.py`):** Non-root (`65534:65534`), `--network none --read-only` AST-whitelisted math verifier. *(Built and tested; not yet wired into live `/ask` runtime.)*
10. **Zero-PII Observability (`Sentry` + `@vercel/functions` metrics + JSON logs):** Emits RED metrics and stage timings in `after()` with zero PII leakage (`0` canary leaks).

---

## 5. Data Model, Keys & Indexes

- **Store Choice:** PostgreSQL 17 (relational CP store) — chosen because GetStudy's core invariants are multi-record transactions (task + subtasks, flashcard review + receipt, ledger reserve/claim/settle) and strict `owner_id` relational/RLS enforcement.
- **Hot Access Patterns & Verified Indexes:**
  - `public.tasks (owner_id, completed, due_date, id)` — workspace grouping & dashboard counts.
  - `public.flashcards (owner_id, subject_id, next_review_date, id)` — due-card deck queries + cursor pagination (superseded redundant `flashcards_owner_subject_idx` with safe `indisvalid` guard).
  - `public.notifications (owner_id, category, is_read) where not dismissed` — cut 4 parallel HTTP requests to 1 RPC (`0.38 ms`).
  - `public.documents (owner_id, created_at desc, id desc)` + `pg_trgm` GIN on `lower(title)` and `lower(file_name)` — keyset search over >100 documents.
  - `public.document_pdf_passages`: `search_terms` GIN (`simple`), expression GIN `document_pdf_passages_folded_gin_idx` (accent-folded corrective FTS), and partial B-tree `(owner_id, document_id) where embedding is not null` for exact owner-scoped vector scans.
  - `course_ai.ledger_attempts (dispatch_state, updated_at) where dispatch_state in ('reserved','sending','uncertain_quarantined')` — bounds stale-attempt sweep scans.
  - `document_internal.active_index_leases (job_id PK, (owner_id, expires_at), (expires_at))` — durable token-fenced worker leasing.

---

## 6. Key Decisions & Trade-Offs (Answer Contract)

| Decision | Solves | Worsens | Change it when… |
|---|---|---|---|
| **Single Postgres 17 (no Redis, no sharding)** | Preserves ACID transactions, `FORCE RLS`, and zero cache-staleness leaks across private student records at `<200 QPS`. | Single primary write ceiling; every `/ask` turn executes 12–17 DB/Auth RPCs (`~185 ms` warm PostgREST p95 at 25 concurrent local accounts). | Hosted Postgres CPU `>70%` sustained, `reserveMs` p95 `>150 ms`, or write QPS `>3,000` (add read replicas for workspace reads first, then isolate/shard ledger escrow). |
| **Global advisory mutex `(7151221, 1)` on AI ledger** | Eliminates race conditions and overspend across global + per-account budget caps with zero deadlocks (canonical lock order). | Serializes all `reserve`/`claim`/`settle` calls across tenants; local ceiling is `~180` RPCs/s (`~60` generated turns/s; `695 ms` p95 at `c=50`). | Sustained generated tutor turns `>25/s` or hosted `reserveMs` p95 `>150 ms` → move to sharded per-period budget escrow / token-bucket leases. |
| **Private `no-store` + Fence 1 & Fence 2 manifest checks** | Guarantees revoked sessions, deleted PDFs, or toggled privacy epochs never leak cached excerpts or prose. | Adds 2 manifest verification DB round-trips per turn and prevents sharing LLM answers across users. | Never relax for private student data; only cache strictly non-private static system prompts (provider prefix caching) or per-owner deterministic math facts keyed by `(ownerId, privacyEpoch)`. |
| **Inline HTTP/SSE `/api/assistant/ask` (`15 s` deadline)** | Simple browser UX and zero background run-state polling overhead on Vercel serverless. | Tight budget (`10–12 s` left for OpenRouter after DB/embed/fences); slow reasoning models time out and create `uncertain_quarantined` rows. | LLM p95 generation time `>10 s` or timeout rate `>2%` → raise inline deadline to `25 s` on SSE, or promote durable async `course_ai.runs` with exponential poll backoff / Realtime push. |
| **Exact owner-scoped vector scan (no global HNSW)** | Preserves `100%` top-K recall under strict multi-tenant RLS (`benchmark-pgvector-filtered.mjs` proves global ANN drops owned hits at low selectivity). | Scan latency grows linearly with a single student's passage count. | Power users exceed `5,000–10,000` passages and dense scan p95 exceeds `150 ms` → adopt pgvector `0.8+` iterative HNSW scans or partitioned vector tables. |
| **PGMQ + off-Vercel Python workers (`180 s` token lease)** | Keeps heavy PDFium/Tesseract/E5 memory & CPU off Vercel serverless; prevents duplicate publishing after worker crash/lease theft. | Adds off-Vercel container operations, requires manual/IaC replica scaling, and introduces queue wait latency during upload spikes. | Queue wait median `>60 s` or 10K+ DAU exam upload spikes (`>10` PDFs/min) → autoscale `pdf-indexer` replicas (`2–12`) on queue depth and wire per-owner SHA-256 dedup. |
| **Co-located single-region (`cdg1` + `eu-west-3`)** | Minimizes chatty Vercel↔Supabase RTT (`<5 ms` vs `~150 ms` cross-continent) and keeps data residency simple. | Single-region blast radius (`cdg1` or `eu-west-3` outage takes down the app). | Availability SLA tightens to `>=99.99%` or non-EU traffic exceeds `30%` with p95 TTFB `>400 ms` → add multi-region read replicas + edge routing. |

---

## 7. Failure Modes, Degradation & Constraint Cascades

### Dependency Degradation Matrix

| Dependency | Failure / Stress Mode | Current Behavior | User Experience | Gap / Required Action |
|---|---|---|---|---|
| **OpenRouter (LLM)** | `429` / `503` / timeout / corrupt receipt | `429` → fail closed, no backup; `503` without `Retry-After` → max 1 designated backup; timeout/corrupt → `uncertain_quarantined` (0 retry, preserves hold). | Degrades to verified course excerpts (`fallback_excerpts_only`); manual Workspace stays 100% live. | **P0 before hosted launch:** Qualify hosted `vercel.json` Schedule (`*/15 * * * *`, `jitter: 15`) + `ai.reconcile.runs{outcome="ok"}` alerting (and optional 5-min companion timer); note `stale_sweep` never auto-releases `provider_uncertain` holds. |
| **Embedding Service (`embedding_server_v2.py` ONNX primary; `serve_embeddings.py` rollback)** | Down / busy / timeout (`500–1500 ms`) | Fails open to lexical FTS + accent-folded corrective search; emits `ai.ask.lexical_fallback`. | Slightly lower paraphrase recall, zero hard errors. | **P0 before hosted launch:** Deploy & qualify `embedding_server_v2.py` (`>=2` replicas behind `/healthz` per `docs/runbooks/embeddings-onnx-cutover-and-rollback.md`); keep legacy `serve_embeddings.py` (`HTTP/1.0`) untouched as rollback only. |
| **PDF Indexer (`index_pdf.py`)** | Worker crash / OOM / slow OCR (`>180 s`) | Background `_JobLeaseRenewer` extends lease up to `900 s`; crashed worker's lease expires and attempt 2 reclaims; old worker fenced by `lease_token`; attempt 3 archives to DLQ. | Upload succeeds immediately; PDF shows "indexing" until published. | **P0:** Deploy `>=2` replicas with queue-depth autoscaling + alert on `0` heartbeats for `>3 min` or queue wait `>60 s`. |
| **Supabase Auth (`GoTrue`)** | Slow / unavailable | `proxy.ts` uses local JWT `getClaims()` (stays up for active cookies), **but `/ask` calls `auth.getUser()` network hop** (`503` if GoTrue is down). | Workspace pages stay navigable until JWT expiry; `/ask` fails `503`. | **P1:** Switch `/ask` fast-path to local `getClaims()` + Postgres `live_account_actor()` (removes GoTrue network SPOF & saves `~65 ms`). |
| **Supabase Postgres** | Pool saturation / failover / outage | All RPCs bounded by `statement_timeout` (`2–4 s`) & `lock_timeout` (`1.5–2.5 s`); `/api/healthz` coalesces probes via 5 s singleflight cache. | Clean `503`/`504` fail-closed responses; zero hanging serverless functions. | **P2:** Measure actual hosted PITR RTO/RPO and automate Storage-API retirement purge. |
| **Rate Limiter (`consume_assistant_query`)** | Boundary burst (`:59` + `:00`) or telemetry spam | Fixed 1-min window allows `2×` burst (`60` req/2s); `/api/auth/session-telemetry` has no rate limit. | Excess `/ask` returns `429` + `Retry-After`; telemetry route could burn `service_role` DB writes. | **P1:** Throttle `record_session_telemetry` per session and consider sliding-window counter on `/ask`. |

### Constraint-Cascade Synthesis (Load-Bearing Ripple Analysis)
- **Cascade 1 — "Financial holds must never double-charge or leak" (`consistency-coordination` + `task-scheduling` + `resilience-failure`):**
  - *Assumption:* Every `reserve` reaches `settle` inside the 15 s request, or is swept by the scheduled reconciler (`*/15 * * * *` with `jitter: 15` on Vercel Hobby — nominal `~30 m` window — or optional 5-minute companion timer; note `stale_sweep` preserves `provider_uncertain` holds until verified).
  - *Invalidating constraint:* Missed/failed HTTP schedule deliveries (Vercel Schedules does not auto-retry failed `path` deliveries) OR slow reasoning models exceeding the `10–12 s` leftover budget.
  - *Affected blocks:* `task-scheduling` (Hobby `*/15 * * * *` + `jitter: 15` in `vercel.json` `schedules`, optional 5-min companion timer), `api-design` (raise inline SSE deadline to `25 s` or move long turns to async runs), `observability` (alert on `oldestUncertainAgeSeconds > 900` and missing `ai.reconcile.runs{outcome="ok"}`).
- **Cascade 2 — "Exam-eve upload & query spike (15× normal at 10K DAU)" (`back-of-the-envelope` + `load-balancing` + `task-scheduling`):**
  - *Assumption:* Single embedding process and 1–2 static PDF workers keep up with evening load.
  - *Invalidating constraint:* 12+ concurrent `/embed` calls + ~1,560 PDF uploads/hour during exam week.
  - *Affected blocks:* `load-balancing` (L7 LB + `/health` readiness across `>=2` embedding replicas), `task-scheduling` (autoscale PDF workers up to `~11` on queue depth, enforce per-owner fairness from `load-fairness.ts`), `blob-store`/`caching` (wire per-owner SHA-256 dedup from `index-dedup-cache.ts`).

---

## 8. Scale Evolution (Rung-by-Rung Roadmap)

| Stage | Current / Next Ceiling | Concrete Trigger Metric | Moves to Execute |
|---|---|---|---|
| **Now → Launch (<=1K DAU)** | Hosted staging qualification, ONNX worker deployment & IaC, PITR drill | Day 1 (pre-launch gate) | Qualify hosted `vercel.json` Schedules (`reconcile-ai-ledger` `*/15 * * * *` + `prune-telemetry` `0 3 * * *`, `3,007 / 5,000` Hobby runs) + `ai.reconcile.runs{outcome="ok"}` alerting; deploy & qualify `embedding_server_v2.py` (`min=2`) & `pdf-indexer` (`min=2`); enable 5–10% server tracing; run hosted PITR drill. |
| **Growth (1K → 10K DAU)** | `/ask` 12–17 RPC RTT fan-out, exam-eve OCR queue backlog, 1.8 TB/yr PDF growth, telemetry spam | `/ask` p95 `>8 s`, queue wait `>60 s`, or `>500` PDFs/day | Replace `auth.getUser()` with local `getClaims()` in `/ask`; combine pref/memory reads; autoscale `pdf-indexer` (`2–12`) on queue depth; wire per-owner SHA-256 index dedup & noisy-neighbor caps (`index-dedup-cache.ts`, `load-fairness.ts`); throttle `session-telemetry`. |
| **Scale (10K → 50K DAU)** | Global ledger mutex `(7151221, 1)` (`~60` turns/s), PostgREST pool queuing, exact vector scan on heavy owners | `reserveMs` p95 `>150 ms`, DB CPU `>70%`, or dense scan p95 `>150 ms` | Add Supabase read replica for workspace reads; shard ledger budget into per-period/per-cohort escrow buckets; adopt pgvector `0.8+` iterative HNSW or partitioned passages; promote durable async runs with Realtime/backoff SSE (replacing 600 ms polling). |

---

## 9. Complete 21-Block Coverage Sweep

| Layer | Block | Status in GetStudy |
|---|---|---|
| **L0 Frame** | `requirements-scoping` | **Addressed** (§1 + `ARCHITECTURE.md` + `AI-V83-DEPLOYMENT-TOPOLOGY.md`). |
| **L0 Frame** | `back-of-the-envelope` | **Addressed** (§2, computed with `botec.py` for 1K / 10K / 50K DAU). |
| **L1 Edge** | `dns` | **Deferred** (managed by Vercel DNS + Supabase managed endpoints; revisit at multi-region `>=99.99%`). |
| **L1 Edge** | `load-balancing` | **Partial** (Vercel edge handles web/API; off-Vercel `embedding_server_v2.py` exposes `/healthz` and needs hosted L7 LB + `>=2` replicas). |
| **L1 Edge** | `content-delivery` | **Addressed** (Vercel Edge CDN for static JS/CSS; private student data & PDFs explicitly `private, no-store`). |
| **L2 Services** | `api-design` | **Addressed** (§3: bounded JSON, CSRF, `Idempotency-Key`, keyset pagination, `429 Retry-After`, `X-Request-Id`). |
| **L2 Services** | `service-decomposition` | **Addressed** (Modular Next.js monolith + 3 isolated Python worker/compute planes; avoids microservice tax). |
| **L3 State** | `data-storage` | **Addressed** (§5: Postgres 17 + `pgvector 0.8`, 83 migrations, verified indexes, vertical-first plan). |
| **L3 State** | `caching` | **Addressed** (5s singleflight on `/healthz`; private answer cache deliberately OFF; prefix cache & dedup staged in `index-dedup-cache.ts`). |
| **L3 State** | `blob-store` | **Addressed** (Private Supabase Storage `study-documents`, off-host deletion journal, Storage-API-only deletes). |
| **L3 State** | `sequencer` | **Addressed** (`gen_random_uuid()` + deterministic RFC 4122 v5 run UUIDs from `(userId, idempotencyKey)` + `bigint` PGMQ `msg_id`). |
| **L3 State** | `sharded-counters` | **Deferred** (Per-owner counters and 30/min query windows have low single-key write rate; revisit only if global public counters are added). |
| **L3 State** | `distributed-search` | **Addressed** (Postgres FTS GIN + accent-folded corrective GIN + `pg_trgm` + exact owner-scoped 384d E5 vectors; Elasticsearch/OpenSearch deferred until Postgres search latency breaches SLO). |
| **L4 Async** | `messaging-streaming` | **Addressed** (PGMQ `getstudy_pdf_index` with `after()` telemetry offloading; Kafka/SQS unnecessary at `<50` jobs/s). |
| **L4 Async** | `task-scheduling` | **Strong (Local) / Hosted Unqualified** (PGMQ token-fenced leases, daily `prune-telemetry` cursor schedule, and `*/15 * * * *` `reconcile-ai-ledger` schedule with `jitter: 15` and differentiated `outcome` tags are configured in `vercel.json` `schedules`; hosted delivery & alerting still require staging verification). |
| **L5 Correctness** | `consistency-coordination` | **Addressed** (Strong CP ledger via canonical `pg_advisory_xact_lock`, fencing tokens on PDF/run leases, optimistic revision lock on session notes). |
| **L6 Ops** | `resilience-failure` | **Partial** (Timeouts, kill switches, zero-retry uncertain quarantine, lexical fallback are strong; **missing circuit breaker/replica pool on embeddings & rate limit on `session-telemetry`**). |
| **L6 Ops** | `observability` | **Partial** (Zero-PII logs + Vercel Custom Metrics + 3 runbooks are strong; **server tracing disabled & live alerts not yet provisioned**). |
| **L6 Ops** | `distributed-logging` | **Deferred** (Managed Vercel + Supabase log drains + zero-PII structured JSON suffice through 10K–50K DAU). |
| **L7 Growth** | `scaling-evolution` | **Addressed** (§8 concrete rung-by-rung triggers). |
| **Render** | `architecture-diagram` | **Addressed** ([getstudy-architecture.html](getstudy-architecture.html)). |

---

## 10. Quality Bar Self-Score (`proyecto26` 0–5 Rubric) & Open Questions

| Dimension | Score (0–5) | Assessment & Exact Move to Reach 5/5 |
|---|---:|---|
| **Fundamentals** (consistency, replication, sharding) | **5 / 5** | Canonical lock ordering, Supavisor transaction-pool safety, Fence 1/2 read-time auth, and honest RLS-filtered ANN recall proof. |
| **Building blocks** (behavior under stress) | **4.0 / 5** | Postgres, PGMQ leases, `16 KiB` wire contract, immutable retries, and `embedding_server_v2.py` ONNX queues are hardened; **staged V8.3 modules still require async worker promotion before activation.** |
| **Requirements** (functional, NFR, out-of-scope) | **4.5 / 5** | Crisp specs & `NO_GO` gates; needs release-owner sign-off on launch DAU and availability SLA nines. |
| **Trade-offs** (solves / worsens / change-when) | **5 / 5** | Every architectural choice backed by concrete numeric triggers in §6. |
| **Numbers** (QPS, storage, bandwidth, workers) | **4 / 5** | Local baselines + `botec.py` 1K/10K/50K tiers complete; hosted cloud latency, OpenRouter TTFT, and hosted PITR RTO remain `UNKNOWN`. |
| **Failure & Ops** (SPOFs, degradation, recovery) | **3.5 / 5** | Strong fail-closed design, Vercel Hobby Schedules configured (`3,007 / 5,000` monthly runs) with `outcome="ok"` separation; **still blocked on hosted staging qualification, worker IaC/redundancy, tracing, and PITR drill.** |
| **Collaboration & Evolution** (adapts to constraints) | **4.5 / 5** | Cleanly separates YAGNI items from real triggers; open owner decisions listed below. |
| **Total** | **30.5 / 35** | **Weakest dimension: Failure & Ops (`3.5/5`)** — raised to `4.5+/5` by qualifying hosted Vercel Schedules + alerts, deploying `embedding_server_v2.py` & `pdf-indexer` (`min=2` replicas), and completing one timed hosted PITR drill. |

### Open Questions for Owner Sign-Off
1. **Schedule cadence & commercial tier:** Keep Vercel Hobby `schedules` (`*/15 * * * *` + `jitter: 15`, `3,007 / 5,000` runs, personal/non-commercial), pair with an external 5-min companion timer, or upgrade to Vercel Pro before commercialization?
2. **Worker hosting platform:** Fly.io, Railway, Cloud Run, ECS, or Docker/systemd VPS for `pdf-indexer`, `embedding_server_v2` (ONNX), and `scientific_sandbox`?
3. **Launch tier & SLA:** Target initial DAU (1K Beta vs. 10K Launch) and availability target (`99.5%` vs. `99.9%`)?

---

### Validation Gate
- [x] Every row in §6 Key decisions has a **non-empty "Worsens"** and a concrete numeric breaking point.
- [x] §2 estimates carry **units**, state assumptions, and are verified with `botec.py`.
- [x] §7 names a **degradation path** for each critical dependency (not just "retry").
- [x] Each component in §4 ties to a **requirement or number** in §1–§2.
- [x] The 21-block coverage sweep (§9) ran: media / IDs / search / logs / SLOs / counters / DNS each addressed or explicitly deferred.

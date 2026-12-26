# GetStudy Performance & Observability Baseline (`PERF.md`)

> **Captured:** 2026-12-25T20:22:51Z · **Baseline Commit:** `ba79327` + Stage 1 (`Slices 1.1–1.2`)
> **Harness:** `scripts/profile-stage1-baseline.mjs` against isolated disposable Supabase (`gsdisp1`, 77/77 migrations) + production `next build` / `next start` (`GETSTUDY_STRUCTURED_LOGS=1`).
> **Privacy & Safety (`H25`):** Strictly synthetic tenant data, zero PII (`Fault #13`: 0 canary appearances across 5,691 bytes of live server logs and all responses), `EXPLAIN (ANALYZE, BUFFERS)` executed exclusively inside rolled-back transactions.
> **Release Posture:** Production AI release remains **`NO_GO`** until Stage 2 durable reconciliation, full input-manifest authorization fence, and hosted verification gates pass.

---

## 1. Emitted Telemetry Surface (`Slice 1.1`)

### Low-Cardinality Vercel Custom Metrics (`@vercel/functions@4.0.8`)
All metric tags pass through `sanitizeMetricTags()` in `src/lib/observability.ts` (strictly allowlisted bounded keys: `outcome`, `route`, `scope`, `status_class`, `error_code`, `stage`, `fallback_reason`, `intent`, `provider`, `mode`, `entry_point`; zero `userId`, `requestId`, `email`, or UUID values). Telemetry errors are caught and swallowed so observability failure can never alter HTTP responses (`H13`).

| Metric Name | Type / Query | Bounded Tags | Notes |
|---|---|---|---|
| `api.requests` | Counter (`sum`) | `scope`, `route`, `status_class`, `outcome`, `entry_point` | Skips `/api/healthz`; covers `/api/admin/{users,workers,analytics,health}` & `/api/assistant/{preferences,memory,proposals,workflows}` |
| `api.duration_ms` | Duration (`p75`, `p95`, `max`) | `scope`, `route`, `outcome` | End-to-end handler duration |
| `ai.studio.requests` | Counter (`sum`) | `scope`, `route`, `status_class`, `outcome` | Emitted in `studio-http.ts` (`studio-api.ts` remains pure-Node) |
| `ai.studio.duration_ms` | Duration (`p75`, `p95`, `max`) | `scope`, `route`, `outcome` | Admin AI Studio RPC duration |
| `ai.ask.requests` | Counter (`sum`) | `scope`, `route`, `status_class`, `outcome`, `mode`, `intent` | `/api/assistant/ask` outcomes |
| `ai.ask.duration_ms` | Duration (`p75`, `p95`, `max`) | `scope`, `route`, `outcome`, `mode`, `intent` | `/api/assistant/ask` wall-clock |
| `ai.ask.stage_duration_ms` | Duration (`p75`, `p95`, `max`) | `scope`, `route`, `stage` | `retrieve`, `generate_verify` |
| `ai.ask.lexical_fallback` | Counter (`sum`) | `scope`, `route`, `fallback_reason` | `unconfigured`, `timeout`, `http_error`, `body_too_large`, `invalid_response`, `unavailable`, `aborted` |

### Runbooks (`docs/runbooks/`)
- `docs/runbooks/ai-ask-latency-and-errors.md`
- `docs/runbooks/ai-ledger-and-reconciliation.md`
- `docs/runbooks/pdf-indexer-queue-backlog.md`

### Zero-Oracle & Zero-PII Verification (`H13`, `Fault #13`)
- **`ADM-01` Zero-Oracle Parity (`[Local: PASSED]`):** Unauthorized `/api/admin/{users,health,workers,analytics,ai/overview}` return status `404`, `content-type: application/json`, `cache-control: private, no-store`, `x-content-type-options: nosniff`, body `{"error":"not_found"}`, and **no `X-Request-Id`**, matching genuinely nonexistent `/api/admin/__nonexistent_zero_oracle_probe__` (via `/api/admin/[...slug]/route.ts`) byte-for-byte.
- **Zero-PII Synthetic Canary (`[Local: PASSED]`):** `0` appearances of `CANARY-PII-7c4e91b2-student@example.edu` across structured logs, metric tag sanitizer, Sentry `sanitizeSentryError`, HTTP responses, and 5,691 bytes of live Next.js server logs.

---

## 2. Baseline Measurements (`[Local]` vs `[Hosted]`)

### 2.1 PostgreSQL Ledger Lock Contention on Global Mutex `(7151221, 1)`
Full 3-RPC lifecycle (`course_ai_reserve_attempt` → `course_ai_claim_dispatch` → `course_ai_settle_attempt`) via PostgREST against an active synthetic `local` published config revision and approved endpoint (`max_concurrency = 100`, `0` errors across all runs).

| Workload (`[Local]`) | OK / Total | Wall (ms) | Throughput (RPCs/s) | Reserve p50 / p95 / p99 (ms) | Claim p50 / p95 (ms) | Settle p50 / p95 (ms) |
|---|---:|---:|---:|---:|---:|---:|
| Sequential (`c=1`, 15 attempts) | 15 / 15 | — | ~20 | 17.88 / 21.47 / 21.47 | 15.89 / 25.78 | 13.80 / 28.43 |
| Burst `c=10` concurrent | 10 / 10 | 335.87 | 89.32 | 164.02 / 252.60 / 252.60 | 73.74 / 129.18 | 37.74 / 51.12 |
| Burst `c=25` concurrent | 25 / 25 | 446.50 | 167.97 | 126.79 / 293.25 / 354.10 | 151.08 / 258.19 | 101.07 / 153.63 |
| Burst `c=50` concurrent | 50 / 50 | 834.77 | **179.69** | 205.48 / **695.74** / 761.62 | 199.57 / 388.68 | 164.51 / 390.43 |
| **Hosted Production (`[Hosted]`)** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** |

**Takeaway (`H02`):** Local PostgREST + global advisory mutex `(7151221, 1)` saturates around **~180 ledger RPCs/s** (~60 complete 3-RPC tutor turns/s; effective serialized service time `E[S] ≈ 5.56 ms`), with zero deadlocks and reserve p95 climbing from `21.5 ms` to `695.7 ms` at 50 simultaneous writers. Neither multi-shard escrow nor speculative `runtime_validation_cache` is justified prior to hosted burst telemetry.

### 2.2 SQL Retrieval Query Plan (`[Local]`, Rolled-Back `EXPLAIN (ANALYZE, BUFFERS)`)
- `public.search_assistant_passages_scored(p_query => 'cauchy convergence', p_document_id => <synthetic>, p_limit => 20)`:
  - Planning time: **`0.047 ms`** · Execution time: **`4.008 ms`** · Shared hit blocks: `802` · Shared read blocks: `0`.
- **Hosted multi-tenant corpus (`[Hosted]`):** **`UNKNOWN`** (blocked pending hosted staging/production access).

### 2.3 `/api/assistant/ask` End-to-End & Per-Stage Breakdown (`[Local]`)
| Path (`[Local]`, 5 runs each) | Status | Mean (ms) | p50 (ms) | p95 (ms) | Observed Stage Breakdown (`GETSTUDY_STRUCTURED_LOGS=1`) |
|---|---:|---:|---:|---:|---|
| Greeting (`mode: 'auto'`) | 200 | 113.05 | 108.56 | 138.20 | Mandatory auth + rate-limit + prefs; 0 retrieval/LLM calls |
| Lexical Retrieval (`generate: false`) | 200 | 137.57 | 133.31 | 153.63 | `authMs: 57.8–70.7`, `rateLimitMs: 8.4–24.8`, `prefsMs: 0`, `embedMs: 0.04–0.15` (`unconfigured`), `retrievalMs: 34.6–42.5` |
| Workspace Read (`mode: 'auto'`) | 200 | 137.63 | 138.55 | 151.27 | Auth + rate-limit + prefs + workspace read snapshot |
| **Hosted `/ask` + OpenRouter TTFT/Gen (`[Hosted]`)** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | **UNKNOWN** | Blocked (`NO_GO` posture + no hosted telemetry credentials) |

**Takeaway:** On local loopback, `authMs` (`~65 ms`) + `rateLimitMs` (`~19 ms`) + `retrievalMs` (`~38 ms`) dominate non-LLM turns. Stage 3B.1 parallelization should focus on independent reads AFTER mandatory auth/rate-limit gates (`H20`), measured against this baseline.

### 2.4 PDF Indexer Worker (`scripts/index_pdf.py --worker --once`, `[Local]`)
- Synthetic single-page PDF (`41,293` bytes), `GETSTUDY_PDF_SEMANTIC=0` (lexical-only):
  - Total wall-clock: **`583.68 ms`** (`publishedCount24h: 1`, `failedCount24h: 0`, `queuedRemaining: 0`).
- **Large OCR PDFs + Semantic Embeddings + Peak RSS (`[Local/Staging]`):** **`UNKNOWN`** (deferred to Stage 2.2 worker safety audit & Stage 4 controlled `A→B→C→D` compute benchmark).

### 2.5 Frontend Bundle & Mobile 4× CPU-Throttled Performance (`[Local]`)
Measured on production `next build --webpack` (`Next.js 16.4.6`, `React 19.3.0`) and Chromium CDP (`390×844`, `Emulation.setCPUThrottlingRate({ rate: 4 })`):

| Metric (`[Local]`) | Value | Target / Notes |
|---|---:|---|
| Total `.next/static/chunks` JS | `170` chunks · **`4,539,613 B`** raw (`4,433 KB`) · **`1,375,243 B`** gzip (`1,343 KB`) | Largest chunks: `9947` (`125 KB` gz), `5940` (`112 KB` gz), `d3ac728e` (`77 KB` gz) |
| `/login` JS loaded | `13` chunks · **`904,919 B`** decoded (`884 KB`) · **`274,610 B`** transferred (`268 KB`) | Exceeds `200 KB` gzip initial-load budget; candidate for Stage 3C bundle audit (`H18`) |
| `/login` total transfer bytes | `465,454 B` (`455 KB`) | Includes HTML/CSS/fonts |
| `/login` 4× CPU load / DOM interactive | `1,209.97 ms` / `119 ms` | Good |
| `/login` first-click Sign In → `/dashboard` | **`987.31 ms`** | Guardrail for Stage 3C lazy-auth evaluation (`H18`) |
| `/ai-assistant` 4× CPU load | `1,083.34 ms` | Good |
| `/ai-assistant` composer keystroke frame latency (4× CPU) | p50 **`48.16 ms`** · p95 **`90.57 ms`** | Well inside `≤ 200 ms` INP Good budget |
| **Hosted RUM / CrUX (`[Hosted]`)** | **UNKNOWN** | Blocked pending hosted deployment telemetry (`S12`) |

---

## 3. Decision-Gate Matrix (`S12` Blocker Policy)

| Candidate Work | Classification | Current Gate Status | Evidence / Reason |
|---|---|---|---|
| Stage 2.1 — Durable ledger reconciliation, frequent runner, PostgREST timeouts, full input-manifest fence | Local + Staging correctness | **READY TO START** | Mandatory financial & tenant-isolation P0s (`C01`, `C41–C44`, `H22`) |
| Stage 2.2 — Language-independent worker safety audit & durable lease hardening | Local + Staging correctness | **READY TO START** | Present-day worker safety (`S09`, `C08–C09`, `C46`) |
| Stage 3A — Cursor-rotated pruning, online index precondition, full-coverage folder CTE | Local + Staging | **READY AFTER STAGE 2** | Deterministic DB safety & bounded batching (`C11–C12`, `H11`, `H23–H24`) |
| Ledger sharding / `runtime_validation_cache` (`H02`, `C05`) | Hosted-gated optimization | **DEFERRED / BLOCKED** | Local 50-conn burst handles ~180 RPC/s (`0` errors); no hosted saturation evidence |
| Stage 3C — `/login` bundle trim (`268 KB` → `<200 KB` transferred) | Local measurable | **COMPLETED & KEPT (`145 KB` transferred)** | `/login` transferred JS cut `-45.8%` (`268 KB` → `145 KB`), decoded `-45.4%`, `clickToDashboardMs` `987ms → 792ms` (`H18`, `H27`, `H14` verified) |
| Stage 4 — Python ONNX vs Rust ONNX (`A→B→C→D` benchmark) | Evidence-gated | **BLOCKED UNTIL STAGE 4** | Must satisfy retrieval parity + absolute SLOs before any Rust code (`S01`, `S10–S11`) |
| Phase 3 — Direct SQL Rust Gateway / Resumable SSE Hub | Hosted-gated | **BLOCKED** | No hosted PostgREST saturation or durable workflow requirement demonstrated (`S03–S05`) |

---

## 4. Keep-or-Revert Experiment Ledger

| Date | Slice / Idea | Metric (Baseline → Result) | Verdict | Notes |
|---|---|---|---|---|
| 2026-12-25 | Slice 1.1 Zero-PII Observability + ADM-01 Catch-All | Canary leaks: `0`; ADM-01 parity: 5/5 byte-identical; offline tests: `+6` green | **Kept** | Pure-Node containment preserved; 0 telemetry overhead errors |
| 2026-12-26 | Track 3C (`Slices 3C.1–3C.4`) Sentry tree-shake, Slim `/login`, Single `<ToastHost />`, Portaled `ObsidianSelect`, Memoized `AiChatComposer`, Auth-First `<Suspense>` & `loadAdminCoreOverview` | Total `.next` JS gzip: `1,343 KB` → **`1,216 KB`** (`-9.4%`); `/login` JS transferred: `268 KB` → **`145 KB`** (`-45.8%`, `13` → `7` chunks), decoded: `884 KB` → **`483 KB`** (`-45.4%`), 4× CPU load: `1,210 ms` → **`941 ms`**, click-to-dashboard: `987 ms` → **`792 ms`**; `/ai-assistant` 4× CPU load: `1,083 ms` → **`886 ms`**, composer keystroke p95: `90.6 ms` → **`68.8 ms`** | **Kept** | `[Local]` `H14` single `.session-toast` verified in live DOM (`1` root / `1` inside open `<Dialog>`), `H27` real HTTP `307`/`404` verified across 8 routes, `test-ui-entry.cjs` `3/3` PASS (`gsdisp3c`), `test:offline` `328/328` PASS (`2` live-skipped), `0` lint/TS/audit errors |

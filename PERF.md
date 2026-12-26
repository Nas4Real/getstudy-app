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
| Stage 4 — Python ONNX vs Rust ONNX (`A→B→C→D` benchmark) | Evidence-gated | **COMPLETED — ARM C (`Python/ONNX`) SELECTED** | Controlled 4-arm benchmark + 2×2 parity matrix proved ONNX runtime drives `-72%` cold start & `-54%` seq p50; Rust (`C→D`) adds only `-2.1 ms` c=4 p95 / `-60 MB` RSS (`S01`, `S10–S11`) |
| Phase 3 — Direct SQL Rust Gateway / Resumable SSE Hub | Hosted-gated | **BLOCKED** | No hosted PostgREST saturation or durable workflow requirement demonstrated (`S03–S05`) |

---

## 4. Keep-or-Revert Experiment Ledger

| Date | Slice / Idea | Metric (Baseline → Result) | Verdict | Notes |
|---|---|---|---|---|
| 2026-12-25 | Slice 1.1 Zero-PII Observability + ADM-01 Catch-All | Canary leaks: `0`; ADM-01 parity: 5/5 byte-identical; offline tests: `+6` green | **Kept** | Pure-Node containment preserved; 0 telemetry overhead errors |
| 2026-12-26 | Track 3C (`Slices 3C.1–3C.4`) Sentry tree-shake, Slim `/login`, Single `<ToastHost />`, Portaled `ObsidianSelect`, Memoized `AiChatComposer`, Auth-First `<Suspense>` & `loadAdminCoreOverview` | Total `.next` JS gzip: `1,343 KB` → **`1,216 KB`** (`-9.4%`); `/login` JS transferred: `268 KB` → **`145 KB`** (`-45.8%`, `13` → `7` chunks), decoded: `884 KB` → **`483 KB`** (`-45.4%`), 4× CPU load: `1,210 ms` → **`941 ms`**, click-to-dashboard: `987 ms` → **`792 ms`**; `/ai-assistant` 4× CPU load: `1,083 ms` → **`886 ms`**, composer keystroke p95: `90.6 ms` → **`68.8 ms`** | **Kept** | `[Local]` `H14` single `.session-toast` verified in live DOM (`1` root / `1` inside open `<Dialog>`), `H27` real HTTP `307`/`404` verified across 8 routes, `test-ui-entry.cjs` `3/3` PASS (`gsdisp3c`), `test:offline` `328/328` PASS (`2` live-skipped), `0` lint/TS/audit errors |
| 2026-12-26 | Stage 4 (`Slices 4.1–4.2`) Controlled 4-Arm Compute Experiment (`A→B→C→D`) + Single-Passage Preemptive Micro-Chunking (`H07`) | **Arm C (`Python/ONNX`) vs Arm A (`PyTorch`)**: cold start `15,996 ms` → **`4,471 ms`** (`-72.0%`), seq p50 `55.7 ms` → **`25.7 ms`** (`-54.0%`), `c=4` p95 `211.5 ms` → **`124.5 ms`** (`0` 503s), `c=8` p95 `407.9 ms` (`2` 503s) → **`224.9 ms` (`0` 503s)**, mixed-contention p95 **`82.1 ms` (`12/12` OK, `0` 503s)**, bg throughput **`15.84 p/s`** (`+50.4%` vs PyTorch `10.53 p/s`), peak RSS `831.4 MB`. **Rust (`C→D`) delta**: `-2.1 ms` c=4 p95, `-60 MB` RSS (`771.4 MB`), slower on mixed p95 (`84.1 ms`) & bg throughput (`15.06 p/s`) | **Select Arm C (`Python/ONNX`)** | `[Local]` `2×2` vector parity `min_cosine = 1.0000000`, `max |Δ| = 2e-7`, `Recall@1 = 0.80 / Recall@3 = 1.00 / MRR@5 = 0.90` identical across all 4 cells; Rust deferred per `S01`/`S10` (insufficient net ROI vs dual-language cost) |
| 2026-12-26 | Stage 5 (`Slices 5.1–5.2`, deferring `5.3`) ONNX Cutover, Deadline Propagation, Remote `/embed-passages` & Bidirectional Rollback Matrix (`Fault #12`) | `X-Request-Deadline-Ms` propagated from `local-embeddings.ts`; `index_pdf.py` `RemotePassageEmbedder` wired with instant unset-env rollback; non-root zero-PyTorch `embeddings-onnx.Dockerfile` + cutover runbook | **Kept** | `[Local]` Bidirectional rollback (`Fault #12`) verified via `test-stage5-cutover.mjs` + live `test_stage5_cutover.py`; `index_pdf.py` remains Python (`S02`); `Slice 5.3` deferred (`S03–S05`); production AI posture remains **`NO_GO`** |
| 2026-12-26 | Radical Fix Plan (`Slices 1–6`, `F1`–`F8`): SSR `pendingTasks` bootstrap, parallel `/subjects` chapter fast-path (`< 500` rows w/ RPC fallback), semantic `<Link prefetch={false}>` sidebar & mobile nav, memoized `FlashcardTableRow` (`content-visibility: auto`, 16-row window, `useDeferredValue`, KaTeX `card.formula`), `/login` `<h1>`, non-prod `session-telemetry` guard, & `--expose-gc` soak | `Tasks (16)` badge SSR-hydrated on frame 0: `2/9` → **`9/9`** routes (`Flashcards (13)` remains client-hydrated on mount via `countDueFlashcards`, avoiding an extra sequential timezone-dependent RTT or DB migration); `/subjects` SSR TTFB: `695 ms` → **`402 ms` median (`323 ms` min, `-42%`)**; `/flashcards` DOM nodes: `1,305` → **`817` (`-37.4%`)**, KaTeX formula verified (`1` `.katex`, `0` `.katex-error`); SPA navigation (`27` real `<Link>` clicks): `1,158 ms` → **`538.7 ms` p50 (`-53.5%`)**; `/login` `<h1>` present, `0` console/page/failed-request errors; Server `--expose-gc` soak (660 reqs): post-GC `heapUsed` `77.94 → 80.23 MB` (**`+2.29 MB`**, zero leak); Client 30-nav CDP GC: post-GC heap `5.24 → 7.52 MB` (**`+2.28 MB`**, zero leak) | **Kept** | `[Local server -> Live Paris Supabase]` `typecheck`, `lint`, `344/344` `test:offline`, `test:python:offline`, and `next build --webpack` all PASS; `0 px` mobile overflow on `9/9` routes; zero DB migrations required; production AI remains **`NO_GO`** |

---

## 5. Stage 4 Controlled 4-Step Compute Experiment (`A → B → C → D`, `[Local]`)

> **Harness:** `scripts/benchmark_embeddings_stage4.py` · **Holdout:** `scripts/eval/multilingual-e5-holdout.json` (20 passages, 20 FR/AR/EN/math/OCR/code-switched queries + >512-token truncation witness `H04`) · **Export:** `scripts/export_e5_onnx.py` (`intfloat/multilingual-e5-small@614241f622f53c4eeff9890bdc4f31cfecc418b3`, opset 17, `onnx_sha256: c3e53c26...`, `onnxruntime 1.32.0`, 2 CPU threads across all arms).

### 5.1 Arm-by-Arm Decomposition (`S11`)
| Metric (`[Local]`, 2 CPU threads) | **A** PyTorch Baseline (`serve_embeddings.py`) | **B** PyTorch + Preemptive Dual Queues | **C** Python / ONNX Runtime + Dual Queues | **D** Rust / ONNX Runtime (`ort` `load-dynamic`) + Dual Queues |
|---|---:|---:|---:|---:|
| Cold start (ms) | `15,996.5` | `16,780.9` | **`4,471.4`** (`-72.0%`) | `2,766.8` (`-82.7%`) |
| Idle / Peak RSS (MB) | `816.3 / 841.0` | `832.2 / 855.2` | **`797.1 / 831.4`** | `738.7 / 771.4` (`-60.0 MB` vs C) |
| CPU-seconds / query | `0.1711` | `0.1852` | **`0.1188`** (`-30.6%`) | `0.1094` (`-36.1%`) |
| Interactive seq p50 / p95 (ms) | `55.7 / 66.0` | `61.8 / 85.8` | **`25.7 / 43.4`** | `25.9 / 37.6` |
| Burst `c=4` p50 / p95 (ms, 503s) | `116.6 / 211.5` (`0`) | `127.5 / 238.3` (`0`) | **`64.1 / 124.5` (`0`)** | `55.1 / 122.4` (`0`) |
| Burst `c=8` p50 / p95 (ms, 503s) | `196.1 / 407.9` (`2`) | `213.4 / 407.1` (`4`) | **`118.6 / 224.9` (`0`)** | `104.6 / 215.6` (`0`) |
| Mixed contention (`H07`) interactive OK / p95 | N/A | `12/12` (`0` 503s) · `155.8 ms` | **`12/12` (`0` 503s) · `82.1 ms`** | `12/12` (`0` 503s) · `84.1 ms` |
| Background throughput (passages/sec) | N/A | `10.53` | **`15.84`** (`+50.4%`) | `15.06` |
| `H04` >512-token truncation detected | `true` | `true` | **`true`** | `true` |

*Key `H07` empirical finding:* Initial unchunked 8-passage background batches held the single inference thread for `~1.5 s`, causing `12/12` interactive `503 busy` rejections under mixed contention. Switching background batches to single-passage micro-chunking with interactive preemption between passages eliminated all `503`s (`12/12` OK, `82.1 ms` p95), eliminated variable-length batch padding waste (raising throughput `5.36 → 15.84 passages/s`), and reduced peak RSS by `114 MB` (`945 → 831 MB`).

### 5.2 Independent 2×2 Vector Compatibility Matrix (`H15`, `S11`)
| Comparison | Min Cosine | Mean Cosine | Max `\|Δ\|` | Recall@1 (all 4 cells) | Recall@3 (all 4 cells) | MRR@5 (all 4 cells) | Wrong-Page Rate | Truncation Parity |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **Python/ONNX (C) vs PyTorch (B)** | **`1.0000000`** | **`1.0000000`** | `2e-7` | **`0.80`** (0 drift) | **`1.00`** (0 drift) | **`0.90`** (0 drift) | `0.20` (0 drift) | **`100%` identical** |
| **Rust/ONNX (D) vs PyTorch (B)** | **`1.0000000`** | **`1.0000000`** | `2e-7` | **`0.80`** (0 drift) | **`1.00`** (0 drift) | **`0.90`** (0 drift) | `0.20` (0 drift) | **`100%` identical** |
| **Rust/ONNX (D) vs Python/ONNX (C)** | **`1.0000000`** | **`1.0000000`** | `1e-7` | Identical | Identical | Identical | Identical | **`100%` identical** |

### 5.3 Multi-Dimensional `S10` Decision Gate
- **Winner for Stage 5:** **Arm C — Python / ONNX Runtime (`embedding_server_v2.py --backend onnx`)**.
- **Rationale:** All mandatory gates pass identically (`1.0000000` cosine parity, zero retrieval drift across all 4 cells of the 2×2 matrix, fail-closed manifest + ORT shared-library SHA-256 verification, zero plaintext query cache). Switching the runtime (`B → C`) delivers `-72%` cold start, `-54%` sequential p50, `-48%` `c=4` p95, `0` overload `503`s at `c=8`, `82.1 ms` mixed-contention p95, and `+50%` background throughput. Switching the language (`C → D`, Rust) yields only `-2.1 ms` on `c=4` p95 and `-60 MB` peak RSS (`7.2%`, since `470 MB` FP32 ONNX weights + ORT arena dominate RAM in both runtimes) while regressing slightly on mixed-contention p95 (`84.1 vs 82.1 ms`) and background throughput (`15.06 vs 15.84 p/s`) and adding a dual-language toolchain/MSRV/CI burden. Rust migration remains **deferred (`NO_GO`)** until hosted scale demonstrates an unmet SLO or cost ceiling (`S01`, `S03`, `S10`).

---

## 6. Full-App Chrome QA & `--expose-gc` Memory Soak (`Radical Fix Plan`, `F1`–`F8`)

> **Captured:** 2026-12-26 · **Base Commit:** `de336ec` · **Target:** Local production `next start` (`next build --webpack`, `Node.js 24`, `--expose-gc --inspect`) connected to live Paris Supabase (`sxysbynbptjfefjcdoow`) with full seeded student dataset (`8` subjects, `28` chapters, `24` tasks, `24` events, `32` flashcards with LaTeX, `10` PDFs, `10` notifications).

### 6.1 Before vs After Verified Scorecard
| Finding | Metric | Baseline (`de336ec`) | After Radical Fixes | Delta / Verdict |
|---|---|---:|---:|---|
| `F1` | Sidebar `Tasks (16)` SSR badge on frame 0 (`Flashcards (13)` client mount) | `2/9` routes | **`9/9` routes** (`Tasks 16` SSR frame 0; `Flashcards 13` client mount) | **Fixed** (SSR `pendingTasks` in `getWorkspaceBootstrap`; intentional zero-migration trade-off vs Slice 1 SQL RPC) |
| `F3` | `/subjects` SSR TTFB (Paris DB) | `695 ms` | **`402 ms` median (`323 ms` min)** | **`-42%`** (`< 500` fast-path w/ RPC fallback) |
| `F4` | Semantic `<Link prefetch={false}>` SPA navigation (`p50`) | `1,158 ms` (`<button>`) | **`538.7 ms`** (`27/27` real `<Link>` clicks) | **`-53.5%`** (`9` desktop / `12` mobile anchors) |
| `F5` | `/flashcards` initial DOM nodes & expanded KaTeX formula | `1,305` nodes · raw formula hidden | **`817` nodes** (`16`-row window) · `.katex = 1`, `.katex-error = 0` | **`-37.4%` DOM** (`Show 16 more` → `32`) |
| `F7` | `/login` semantic `<h1>` | `null` (`<h2>`) | **`"Welcome back to your second brain."`** | **Fixed** (preserves modal `<h2>` on `/`) |
| `F8` | `POST /api/auth/session-telemetry` console noise (non-prod) | `503` (1 console error) | **`200 OK`** (`0` console/page/request errors) | **Fixed** (prod `503` preserved) |

### 6.2 Deterministic `--expose-gc` Server & Client Memory Verdict (`F2`, `F6`)
- **Server SSR Soak (`660` total requests: `150` `/api/healthz` `c=25`, `150` `/login` `c=50`, `60` auth SSR `c=10`, `3 × 100` mixed auth soak waves `c=10`):**
  - Pre-GC RSS climbed to `302.66 MB` (`126.34 MB` `heapUsed`) under wave pressure due to V8 lazy old-gen GC heuristics, then collapsed immediately upon forced GC (`HeapProfiler.collectGarbage` + `global.gc()`).
  - **Post-GC Retained Curve:** `before_soak` (`77.94 MB` `heapUsed`, `165.99 MB` RSS, `1.37 MB` `arrayBuffers`) → `soak_wave_1` (`83.13 MB`) → `soak_wave_2` (`86.53 MB`) → `soak_wave_3` (`87.57 MB`) → `after_3s_cooldown` (**`80.23 MB` `heapUsed`, `173.70 MB` RSS, `1.24 MB` `arrayBuffers`**).
  - **Net Retained Delta:** **`+2.29 MB` `heapUsed`** (`+7.71 MB` RSS, `-0.13 MB` `arrayBuffers`) — **zero retained server memory leak**.
  - **Self-Hosted Operations Guidance:** On memory-constrained self-hosted Node.js containers (`512 MB–1 GB`), set `NODE_OPTIONS=--max-old-space-size=512` (or `768`) so V8 compacts old-gen earlier instead of letting lazy RSS climb above `400 MB` during bursts. (Vercel serverless functions already manage per-isolate memory ceilings automatically.)
- **Client 30-Navigation SPA Heap (`F6`, Chrome CDP `HeapProfiler.collectGarbage`):**
  - Pre-GC (`45.33 MB` → `13.52 MB`) · **Post-GC (`5.24 MB` → `7.52 MB`, net delta `+2.28 MB`)** — **zero retained client leak** across 30 workspace transitions.

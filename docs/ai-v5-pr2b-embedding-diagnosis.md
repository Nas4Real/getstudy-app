# GetStudy AI Core v5.1 — PR 2B Embedding Service Diagnosis, Circuit Breaker & Retrieval Benchmark

## 1. Live Production Root-Cause Diagnosis (`2026-12-29`)

Read-only live probes against `https://getstudy-embeddings.vercel.app/healthz` (Vercel container service in `cdg1`, `prj_HSY6KAHSngC1FZOm9hty1v1WPTgn`):

| Condition | Measured HTTP Transfer | Total CLI Wall Time | Result |
| --- | --- | --- | --- |
| **Cold start (scaled to zero)** | **~6,000 ms** (`00:06`) | `9,398 ms` | `200 {"ok":true}` |
| **Warm container (immediate 2nd probe)** | **~260 ms** (`11 B / 42 B/s`) | `3,506 ms` | `200 {"ok":true}` |

### Why Production `/api/assistant/ask` Logged `embedMs: 2502` + `lexicalFallbackReason: 'timeout'`
- `services/embeddings/Dockerfile.vercel` runs as a scale-to-zero Vercel container (`OMP_NUM_THREADS=1`, non-root `65532:65532`).
- Every cold start executes `verify_bundle(..., check_ort_dylib=True)` (SHA-256 verification of the ~450 MB ONNX bundle + ORT dylib), loads the `multilingual-e5-small` ONNX session into RAM, and runs a warm-up inference — taking **~6,000 ms** total.
- Previously, `/api/assistant/ask` waited the full `2,500 ms` timeout on every cold container request, aborted with `lexicalFallbackReason: 'timeout'`, and did **not** open a circuit breaker or wake the container in the background — meaning consecutive turns during cold boot could each burn `2,500 ms` before falling back to Postgres lexical FTS.

## 2. PR 2B Remediation & Instant Rollback Controls

1. **Configurable Interactive Timeout (`src/lib/ai/local-embeddings.ts`):**
   - `resolveInteractiveEmbeddingTimeoutMs()` defaults to **`800 ms`** (`GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS`, clamped `200..2500 ms`).
   - Warm container calls (~260 ms) retain **~3× headroom**, while cold starts fail fast in `800 ms` instead of `2,500 ms` (**`-1,700 ms` / `-68%` tail latency saved on cold starts**).
   - **Instant Rollback:** Set `GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS=2500` in Vercel Production env to restore the previous `2,500 ms` budget without a code deploy.
2. **Bounded O(1) Per-Instance 60s Circuit Breaker (`src/lib/ai/local-embeddings.ts`):**
   - Active by default on `remote_https` origins (bounded LRU cap `<= 8` origins, configurable cooldown via `GETSTUDY_EMBEDDINGS_BREAKER_COOLDOWN_MS`, default `60,000 ms`).
   - Transitions: `closed` -> `open` on `1` timeout or `2` consecutive transport/HTTP failures -> `half_open` after cooldown (**strictly 1 probe in flight** to prevent thundering herds; concurrent callers short-circuit in `~0 ms` with `fallbackReason: 'circuit_open'`).
   - Caller aborts (`requestSignal.aborted`) release any half-open probe cleanly without tripping the breaker.
3. **Zero-Schedule Background Warm-Up (`src/app/api/ops/wake-pdf-indexer/route.ts` & `src/app/api/assistant/ask/route.ts`):**
   - `warmRemoteEmbeddingService()` calls `GET /healthz` over HTTPS allowlisted host with OIDC headers (`redirect: 'error'`, zero student text/PII, per-origin in-flight coalescing, explicit body cancellation).
   - On `200 OK`, advances an `open` breaker to `half_open` **at most once per open cycle** (never touching `closed` failure counters or active `half_open` probes), so genuine cold starts recover on the next single probe while degraded `/embed` stays protected by the 60s breaker.
   - Piggybacked non-fatally (isolated `try/catch`) on the existing 30-minute `wake-pdf-indexer` schedule (**0 new Vercel schedules**; stays inside Hobby limits) AND triggered asynchronously via `after()` when an interactive turn hits a cold-start `timeout`.

## 3. Retrieval-Quality Trade-Off Assessment (`scripts/test-v5-pr2b-embedding-breaker-and-benchmark.mjs`)

- **Explicit page-directed queries (`"explique la 1ère page"`, `"et la page 2 ?"`):** **0% impact** — page-direct SQL retrieval (`get_assistant_document_pages`) executes `0` embedding calls.
- **Exact identifier queries (`"exercice 12"`, `"théorème 4"`):** **0% impact** — exact identifier retrieval uses deterministic lexical matching with `0` embedding calls.
- **Conceptual / paraphrased FR/AR queries:**
  - When warm (~260 ms < 800 ms): **Full hybrid RRF (dense E5 + Postgres lexical FTS)** succeeds within budget.
  - During the brief cold-start window (~6 s): Circuit breaker fast-paths to Postgres lexical FTS (`0 ms` wasted on turns 2..N while `after()` finishes warming `/healthz`), trading temporary semantic paraphrase recall on the 1 cold turn for `-1,700 ms` to `-2,500 ms` TTFT recovery, and immediately restores full hybrid RRF once `/healthz` returns `200 OK`.

# Runbook: ONNX Embedding Service Cutover & Bidirectional Rollback (`Slice 5.1–5.3`)

> **Selected Runtime (Stage 4 `S10` Gate):** **Arm C — Python / ONNX Runtime + Dual Token-Budgeted Preemptive Queues** (`scripts/embedding_server_v2.py --backend onnx`, `scripts/embeddings-onnx.Dockerfile`).
> **Rust Migration Status (`S01`, `S10`, `S02`):** **Deferred (`NO_GO`)** — controlled 4-arm `A→B→C→D` benchmarking proved ONNX Runtime captures the cold-start (`-72%`), interactive latency (`-54%` seq p50, `-48%` c=4 p95, `0` 503s at `c=8`), and throughput (`+50%`) gains without second-language maintenance overhead. `scripts/index_pdf.py` remains Python per `S02` (I/O + subprocess bound, already hardened with Stage 2.2 durable leases & rootless Docker validation).
> **Production AI Release Posture:** Remains **`NO_GO`** until hosted staging/production verification gates complete (`S12`).

---

## 1. Bidirectional Compatibility & Rollback Matrix (`H16`, `H28`, `Fault #12`)

Every deployment pairing is explicitly verified before cutover and during rollback:

| Caller | Target | Contract / Behavior | Verified |
|---|---|---|---|
| **New Web** (`local-embeddings.ts`) | **Old Embedder** (`serve_embeddings.py`, PyTorch) | Sends `X-Request-Deadline-Ms` (harmlessly ignored by old server); accepts responses with or without `space`/`truncated` while strictly validating `model`, `revision`, and 384d unit norm. | `[Local: PASS]` (`test-stage5-cutover.mjs`) |
| **Old Web** (pre-Stage-0 reader expecting `model`, `revision`, `embedding`) | **New ONNX Embedder** (`embedding_server_v2.py --backend onnx`) | Returns superset JSON `{model, revision, space, embedding, truncated}`; old readers ignore unknown keys safely. | `[Local: PASS]` (`test-stage5-cutover.mjs`) |
| **New Web** (`local-embeddings.ts`) | **New ONNX Embedder** (`embedding_server_v2.py --backend onnx`) | Propagates `X-Request-Deadline-Ms`, validates exact `space: "multilingual-e5-small:v1:384"`, surfaces `truncated` telemetry, falls back cleanly to lexical retrieval on `503 busy` or timeout. | `[Local: PASS]` (`test-stage5-cutover.mjs`) |
| **New Indexer** (`index_pdf.py` with `GETSTUDY_EMBEDDINGS_SERVICE_URL`) | **New ONNX Embedder** (`POST /embed-passages`) | Batches passages to `/embed-passages` with Bearer auth, `X-Request-Deadline-Ms`, and strict model/revision/space/dimension/unit-norm validation; single-passage micro-chunking prevents interactive query starvation (`H07`). | `[Local: PASS]` (`test_stage5_cutover.py`) |
| **Old / Rolled-back Indexer** (in-process PyTorch) | **Existing / ONNX-Indexed Corpus** | Independent 2×2 `(query × passage)` compatibility matrix verified `min_cosine = 1.0000000`, `max |Δ| = 2e-7`, `0` Recall@1/Recall@3/MRR@5 drift across all 4 cells (`H15`). | `[Local: PASS]` (`PERF.md §5.2`) |

---

## 2. Expand → Migrate → Contract Rollout Procedure

1. **Generate & Verify ONNX Provenance Bundle (`H17`):**
   ```bash
   python -B scripts/export_e5_onnx.py --output-dir /models/onnx-bundle
   python -B scripts/export_e5_onnx.py --output-dir /models/onnx-bundle --verify-only
   ```
   Confirm `onnx-export-manifest.json` and `onnx-sbom.cdx.json` are present and `--verify-only` exits `0`.
2. **Deploy Compatible Readers First (`H28`):** Ensure Next.js deployment contains Stage 0 + Stage 5 `local-embeddings.ts` (tolerates both old and new schemas, propagates `X-Request-Deadline-Ms`).
3. **Stand Up Parallel Arm C ONNX Service:** Deploy `scripts/embeddings-onnx.Dockerfile` on a private authenticated host (`GETSTUDY_EMBEDDINGS_TOKEN` >= 24 ASCII chars, non-root `65532:65532`, zero plaintext query cache `H05`). Verify `/healthz` returns `200` and `"backend":"python-onnx"`.
4. **Cut Over Interactive Web Traffic:** Switch `GETSTUDY_LOCAL_EMBEDDINGS_URL` / `GETSTUDY_REMOTE_EMBEDDINGS_URL` to the ONNX service. Monitor `ai.ask.lexical_fallback` and `ai.ask.stage_duration_ms{stage=retrieve}`.
5. **Cut Over Background Indexer Traffic:** Set `GETSTUDY_PDF_SEMANTIC=1`, `GETSTUDY_EMBEDDINGS_SERVICE_URL`, and `GETSTUDY_EMBEDDINGS_TOKEN` on `index_pdf.py` workers. Monitor interactive p95 (`H07` preemption keeps interactive p95 `< 100 ms` under background indexing).
6. **Keep Legacy `serve_embeddings.py` Hot During Rollback Window:** Do **not** delete `scripts/serve_embeddings.py` or `pdf-semantic-requirements.txt` until at least one rollback drill has been exercised in staging (`H16`).

---

## 3. Instant Zero-Code Rollback Procedure

- **Rollback Web Queries to PyTorch:** Point `GETSTUDY_LOCAL_EMBEDDINGS_URL` / `GETSTUDY_REMOTE_EMBEDDINGS_URL` back to `serve_embeddings.py` (or unset to drop cleanly to lexical-only retrieval). Zero reindexing required (`2×2` cosine parity = `1.0000000`).
- **Rollback Indexer Passages to In-Process PyTorch:** Unset `GETSTUDY_EMBEDDINGS_SERVICE_URL` on `index_pdf.py` workers (`load_embedding_backend()` automatically falls back to local `load_embedding_model()`), or set `GETSTUDY_PDF_SEMANTIC=0` for lexical-only indexing.

---

## 4. Deferred Slice 5.3 Scope (`S03–S05`, `H09`)
- `getstudy-crop` / `getstudy-math` Rust extraction, standalone Vercel Schedules migration (`H09`), and an EU Rust AI Gateway / durable owner-scoped SSE event log remain **explicitly deferred** until live hosted telemetry demonstrates a concrete saturation or cost bottleneck (`PERF.md §3`).

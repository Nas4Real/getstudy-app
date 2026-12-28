# PR A1 — Isolated ONNX Embeddings Service (`getstudy-embeddings`) Qualification Report

- **Date (UTC):** `2026-12-28`
- **Repository Baseline:** `Nas4Real/getstudy-app` `main` @ `1f747be3569a524e9b11f93c6abe28f424fc501f`
- **Immutable Option 1B Release:** `onnx-e5-small-v1-ort1.32.0` (built & Sigstore-attested on `main`, GitHub Actions Run `52333339828`)
  - **Model:** `intfloat/multilingual-e5-small@614241f622f53c4eeff9890bdc4f31cfecc418b3` (`multilingual-e5-small:v1:384`)
  - **Artifact Tarball SHA-256:** `29ac2ef53af0f274dfa1a83e64e3f4497ebb984afa6df52773177d4c6c8b84a3` (`283,565,954` bytes)
  - **Inner `model.onnx` SHA-256:** `5317059bc8c274fc64dc0023807a867b9a0bc9aed2f1f7f5410a7c5db8ef0608`
  - **Parity & Retrieval Verification (CI `linux/amd64`):** `min_cosine_parity = 1.0`, `holdout_recall_at_3 = 1.0` (`20/20` FR/AR/EN/OCR queries), PyTorch-free smoke `dim = 384`, `norm = 1.0`.
- **Isolated Vercel Project:** `nas-9c1f/getstudy-embeddings` (`prj_HSY6KAHSngC1FZOm9hty1v1WPTgn`, Hobby, region `cdg1` Paris)
- **Production Deployment:** `dpl_7NfMd13V8v8qKiRH7T9Si3E1fdJi` (`https://getstudy-embeddings.vercel.app`)
- **Production AI Posture:** Still strictly **`NO_GO`** (`getstudy-app` Production env vars were NOT modified yet).

---

## 1. Secret Isolation & Security Boundary Verification

| Check | Outcome | Evidence |
|---|---|---|
| **Zero Shared Secret Pool** | **PASSED** | `vercel env ls --project getstudy-embeddings` contains **only** 6 variables (`GETSTUDY_EMBEDDINGS_TOKEN` Secret + 5 `GETSTUDY_OIDC_ALLOWED_*` Config vars). Zero `OPENROUTER_API_KEY`, zero `SUPABASE_URL`, zero `SUPABASE_SERVICE_ROLE_KEY`, zero `CRON_SECRET`. |
| **Zero Build-Time Secrets** | **PASSED** | `services/embeddings/Dockerfile.vercel` downloaded the public GitHub Release tarball, verified pinned `ONNX_ARTIFACT_SHA256` (`29ac2ef5...`) + `onnx-export-manifest.json` + `libonnxruntime.so` SHA-256 via `verify_onnx_artifact.py extract`, and deleted the tarball in one layer. |
| **Read-Only Non-Root Container** | **PASSED** | `chown -R 0:0 /app /models && chmod -R a-w,a+rX /app /models`; runtime `USER 65532:65532`, `HF_HUB_OFFLINE=1`, `OMP_NUM_THREADS=1`, `--threads 1`, zero PyTorch. Final image size: **`405.43 MB`** (`[cdg1]`, built in `58.5s`). |
| **Edge Deployment Protection** | **PASSED** | `ssoProtection: { deploymentType: "all" }`, `protectionBypass: {}` (temporary qualification bypass secret revoked & `GETSTUDY_EMBEDDINGS_TOKEN` rotated afterward). Unauthenticated `GET /healthz` → `HTTP 302` (`vercel.com/sso-api`); unauthenticated `POST /embed` → `HTTP 401`. |
| **Two-Project Cross-Environment OIDC Rejection** | **PASSED** | Sending `getstudy-app`'s `development` OIDC JWT via `x-vercel-trusted-oidc-idp-token` to `getstudy-embeddings` Production returned **`HTTP 403 TRUSTED_SOURCES_ENVIRONMENT_MISMATCH`** (`cdg1`). Trusted Sources allows only `prj_0TWdvJZh2o741Y8ja27psDxBRx77` (`getstudy-app`). |
| **Application-Level Dual-Factor Auth & Minimal `/healthz`** | **PASSED** | Warm `GET /healthz` returned `HTTP 200 {"ok":true}` (zero model/revision/backend metadata). `POST /embed` with valid Bearer but missing `x-vercel-trusted-oidc-idp-token` → **`HTTP 401 {"error":"unauthorized"}`**. `POST /embed` with wrong Bearer → **`HTTP 401 {"error":"unauthorized"}`**. |

---

## 2. Measured Container Latency (`cdg1` Paris)

- **Cold container startup (manifest + ORT dylib SHA-256 verification + ONNX session load + warmup inference + CLI round-trip):** `~5.0s` (`COLD_MS=5031` total wall time including CLI startup; confirms PR A1's 2,500ms interactive `/ask` cap will cleanly degrade request #1 to lexical FTS while warming the container!).
- **Warm `/healthz` end-to-end from remote client:** `0.47s` (`TIME_TOTAL=0.474885s` including client TLS + RTT to `cdg1`).
- **Warm `/embed` auth rejection end-to-end:** `0.35s` (`TIME_TOTAL=0.354235s`).

### Explicitly Deferred / Not Yet Measured Live
- **Live `getstudy-app` Production → `getstudy-embeddings` Production end-to-end `/embed` (with real `production` OIDC JWT) & peak RSS under concurrent interactive + indexing load:** Pending explicit user authorization to wire `GETSTUDY_REMOTE_EMBEDDINGS_URL`, `GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS`, and a matching rotated `GETSTUDY_REMOTE_EMBEDDINGS_TOKEN` on `getstudy-app` Production (after redeploying `getstudy-embeddings` with the newly rotated token).
- **Two-project `preview` → `production` live OIDC probe** (in addition to verified `development` → `production` edge `403` and unit-tested `preview` → `production` app `401`): Verify during first staging/Preview cross-project test in PR A2/A3.

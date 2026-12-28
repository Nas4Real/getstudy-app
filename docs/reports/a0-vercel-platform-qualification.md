# PR A0 — Hosted Vercel Hobby Platform Compatibility, Secret-Isolation & OIDC Qualification Report

- **Date (UTC):** `2026-12-28`
- **Repository Baseline:** `Nas4Real/getstudy-app` `main` @ `e706cc80724c1abd91cf2a1a17d568c9ae024cd3`
- **Vercel Account / Scope:** `nas-9c1f` (`team_EMK7AHQzxkwI5qVtjdYhJuRg`, Plan: `Hobby`)
- **Vercel CLI Versions Observed:** Local `63.1.0`; Hosted Build Runtime `69.8.0`
- **Disposable Qualification Project:** `getstudy-a0-qual` (`prj_A2YB7Kxv9e6oj5yYZgDic5P5k9f5`) — created strictly for A0 with synthetic canary secrets (`CANARY_WEB_SECRET`, `CANARY_WORKER_SECRET`, `CANARY_PROBE_TOKEN`, `CRON_SECRET`), zero production credentials, zero OpenRouter calls, and **permanently deleted** upon completion (`vercel projects ls` confirmed clean).
- **Production Impact:** **Zero.** `getstudy-app` (`prj_0TWdvJZh2o741Y8ja27psDxBRx77`) and Production Supabase (`sxysbynbptjfefjcdoow`) were untouched. Production AI remains strictly **`NO_GO`**.

---

## 1. Executive Decision Matrix (Locked for PR A1 – PR B2)

| Experiment | Result | Empirical Evidence | Architectural Decision Locked |
|---|---|---|---|
| **A0-1: Vercel Services Per-Service Secret Isolation** | **DISQUALIFIED** for single-project shared-env hosting | Private container `services/probe` reported `hasCanaryWebSecret: true`, `hasCanaryWorkerSecret: true`, `hasCronSecret: true`, `hasCanaryProbeToken: true`. `vercel env add` supports only project/environment/branch scopes (no per-service scope). | **Do NOT co-locate `embeddings`, `pdf-indexer`, `pdf-parser`, or `sci-sandbox` inside the `getstudy-app` Vercel project.** Deploy each trust boundary as its own **separate Vercel Project** (independent env pool) or isolated EU container host. |
| **A0-2: Vercel OIDC Workload Identity & Trusted Sources on Hobby** | **PARTIAL PASS** (single-project `dev → prod` edge denial & Preview/Prod JWT claim split verified; two-project `preview → prod` denial deferred to PR A1) | `oidcTokenConfig: { enabled: true, issuerMode: "team" }` active on Hobby. `x-vercel-oidc-token` RS256 JWT (7200s TTL) injected on every function call with signed `iss`, `aud`, `owner_id`, `project_id`, `environment` (`"production"` vs `"preview"`). JWKS (`https://oidc.vercel.com/nas-9c1f/.well-known/jwks`) returned `HTTP 200` (2 `RS256` keys). `ssoProtection: { deploymentType: "all" }` blocked unauthenticated Production alias traffic at edge (`HTTP 302` → SSO). Sending a `development` OIDC token via `x-vercel-trusted-oidc-idp-token` to Production returned **`HTTP 403 TRUSTED_SOURCES_ENVIRONMENT_MISMATCH`**. | Use **separate trust-boundary Vercel Projects** with `ssoProtection: { deploymentType: "all" }` + **Trusted Sources OIDC** (`production` → `production` only) **AND** application-level RS256 OIDC JWT verification (or rotatable per-service Bearer token + explicit HTTPS hostname allowlist). Verify two-project `preview → production` rejection live when creating the first separate service project in **PR A1**. |
| **A0-3: Container Runtime, Cold/Warm Latency & Limits on Hobby** | **PARTIAL PASS** (container build, `cdg1` placement, cold/warm latency, `getDeadline()`, `waitUntil()` verified; Next.js `after()`, 4.5 MB cap, and live `SIGTERM` 30s drain deferred to PR A1/A2) | `buildah 1.43.4` built pinned `python:3.13-slim@sha256:168d3a5d...` (`linux/amd64`, non-root `uid: 65532`, `port: 80`) in `3.8s–11s` on Hobby build machine (`2 vCPU / 8192 MiB`, `39.89 MB` image), deployed to **`cdg1` (Paris)**. Cold invocation: **`993 ms`** (`preview: 1008 ms`). Warm invocation: **`32 ms`** (`uptimeSec: 3.827`). Fluid Compute `getDeadline()` reported **`300s`** remaining. `waitUntil()` verified. | Python OCI container hosting in `cdg1` is viable on Hobby for scale-to-zero services (`embeddings`, `sci-sandbox`, `pdf-indexer`/`pdf-parser`), subject to Hobby's 4 CPU-hrs/mo, 2 GB RAM, 4.5 MB request/response cap, and VCR `\$0.10/GB` storage tracking. Measure `after()`, 4.5 MB body cap, and `SIGTERM` drain in PR A1/A2. |
| **A0-4: Static `schedules` Delivery Alongside `services` & `regions: ["cdg1"]`** | **PASSED** | Static schedule `a0-schedule-probe` (`*/30 * * * *`, `jitter: 15`, `GET /api/schedule-probe`) registered as `sch_01MAYJEFXMQCBRZ0M4QN2Z5WZH` (`state: "active"`). Real invocation via `vercel schedules invoke` completed cleanly (`schx_3KE9DH8WD1E41BFA5G6FFS8FH1`, `status: "succeeded"`, `averageDurationMs: 10`, fail-closed `404` without `CRON_SECRET`). | `vercel.json` `schedules` + `regions: ["cdg1"]` continue working cleanly on Hobby (`4,495 / 5,000` monthly headroom after PR A2's 30-min recovery sweep). |
| **A0-5: Existing `getstudy-app` Toolchain (`next@16.4.6` + `--webpack` + Sentry + BotID + `src/proxy.ts`)** | **PASSED** | Production `getstudy-app` (`e706cc8`) already runs on Vercel Hobby `cdg1` (`Node 26.x`, `next@16.4.6 --webpack`, `@sentry/nextjs@11.19.0`, `botid@1.5.17`, `src/proxy.ts`). Keeping `getstudy-app` as a standard Next.js project (rather than converting it to multi-service `services`) eliminates unnecessary `vercel.json` risk while preserving strict secret isolation! | Keep `getstudy-app` as a single Next.js Vercel project calling separate trust-boundary service projects over verified OIDC/HTTPS allowlists. Defer `workflow >= 5.0.0-beta.33` (`withWorkflow`) qualification to **PR B0** as planned. |

---

## 2. Raw Empirical Measurements Recorded

### 2.1 Deployments & Build Telemetry (`getstudy-a0-qual`)
- **Production deployment:** `dpl_G1SwXSiTjseWqQRF32R6doSrnetv` (`Ready`, `11s` total build, `buildah` container build `3.8s`, `cdg1`).
  - `services/probe/container`: `39.89 MB` `[cdg1]`
  - `services/web/index`: `115.58 KB` `[cdg1]`
- **Preview deployment:** `dpl_KM7WNAD2XjXQS9td2SkbsK67ADcK` (`Ready`, `7s` total build, `cdg1`).
- **Build machine:** `2 vCPU`, `8192 MiB RAM` (`basic`, `plan-default`).

### 2.2 Secret-Sharing Evidence (Non-Secret Booleans Only)
From `GET /api/qual` → private binding `PROBE_SERVICE_URL/probe`:
```json
{
  "service": "probe",
  "uid": 65532,
  "port": "80",
  "vercelEnv": "production",
  "vercelRegion": "cdg1",
  "uptimeSec": 0.035,
  "envVisibility": {
    "hasCanaryWebSecret": true,
    "hasCanaryWorkerSecret": true,
    "hasCanaryProbeToken": true,
    "hasCronSecret": true,
    "hasVercelOidcToken": false
  }
}
```
- **Observation 1:** `probe` inherited `CANARY_WEB_SECRET` and `CRON_SECRET` even though it had no top-level public rewrite (`GET /probe` publicly returned `404`). Private routing ≠ secret isolation.
- **Observation 2:** `services/probe` did **not** receive `VERCEL_OIDC_TOKEN` in `os.environ` (`hasVercelOidcToken: false`); Node `services/web` received the short-lived OIDC token strictly via the `x-vercel-oidc-token` request header (`headerPresent: true`, `envPresent: false`).

### 2.3 OIDC JWT Claims Observed (Signature Never Logged)
- **Production (`dpl_G1SwXSiTjseWqQRF32R6doSrnetv`):**
  - `iss`: `"https://oidc.vercel.com/nas-9c1f"`
  - `aud`: `"https://vercel.com/nas-9c1f"`
  - `environment`: `"production"`
  - `owner`: `"nas-9c1f"`, `project`: `"getstudy-a0-qual"`
  - `exp - iat`: `7200` seconds (2 hours)
  - Claim keys: `["aud","deployment_id","environment","exp","iat","iss","nbf","owner","owner_id","plan","project","project_id","scope","sub"]`
- **Preview (`dpl_KM7WNAD2XjXQS9td2SkbsK67ADcK`):**
  - Identical structure with `environment: "preview"`.
- **JWKS Endpoint:** `GET https://oidc.vercel.com/nas-9c1f/.well-known/jwks` → `HTTP 200`, `2` keys (`RS256`).
- **Edge Protection Verification (`ssoProtection: { deploymentType: "all" }`):**
  - Raw unauthenticated request to `https://getstudy-a0-qual.vercel.app/api/qual` → `HTTP 302` redirect to `https://vercel.com/sso-api?...` (did not reach application code).
  - Request carrying local `development` `VERCEL_OIDC_TOKEN` in `x-vercel-trusted-oidc-idp-token` → `HTTP 403` with body `TRUSTED_SOURCES_ENVIRONMENT_MISMATCH` (served from `cdg1`).

### 2.4 Notable Edge Caveat Discovered During A0
- Default project creation sets `ssoProtection: { deploymentType: "all_except_custom_domains" }`, which leaves `https://<project>.vercel.app` publicly reachable by default. Every separate internal service project (`getstudy-embeddings`, `getstudy-pdf-indexer`, `getstudy-pdf-parser`, `getstudy-sci-sandbox`) **MUST** explicitly set `ssoProtection: { deploymentType: "all" }` **AND** enforce fail-closed application-level OIDC RS256 JWT + Bearer verification on every non-`/healthz` route.

---

## 3. Clean Teardown Verification

- Deleted `prj_A2YB7Kxv9e6oj5yYZgDic5P5k9f5` (`getstudy-a0-qual`) via `DELETE /v9/projects/prj_A2YB7Kxv9e6oj5yYZgDic5P5k9f5`.
- Verified `vercel projects ls` lists only the original 7 projects under `nas-9c1f`.
- Removed temporary local scratch directory including `.env.local`.

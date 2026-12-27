# GetStudy AI Assistant — Engineering Hardening & Verification Report (Vercel Hobby Edition)

> **Date:** 2026-12-27  
> **Base Commit:** `d9bcfb5` (`main`)  
> **Target Branch:** `feat/ai-assistant-hobby-hardening`  
> **Platform Target:** Vercel Hobby (Free Plan) + Supabase PostgreSQL 17 (`eu-west-3`) + Off-Vercel Python/ONNX Workers  
> **Release Posture:** **Production AI remains `NO_GO`** until hosted staging qualification (Vercel Hobby `schedules` delivery, `ai.reconcile.runs{outcome="ok"}` alerting, and `embedding_server_v2.py` ONNX deployment) completes.

---

## 1. Executive Summary

This hardening wave resolves the concrete student-experience, multilingual wire-contract, financial-idempotency, SSE concurrency/privacy, and free-tier reconciliation scheduling gaps identified in the post-`d9bcfb5` code audit — **without** introducing an architectural redesign, without adding npm dependencies, and without weakening any existing security fence or rollback path (`scripts/serve_embeddings.py` remains untouched).

| Area | Before (`d9bcfb5`) | After (Slices 1–4) |
|---|---|---|
| **Multilingual & LaTeX Request Wire Limit** | `4,096 B` cap caused valid 1,499-char Arabic + 1,600-char history payloads (`~5.8–6.5 KB`) to hit `413` or silently drop history under a rough `3,200 B` heuristic. | Single-source **`16,384 B` (`16 KiB`)** wire cap with **exact `JSON.stringify` UTF-8 byte counting** (`ask-client-contract.ts`), preserving all semantic limits (`1,500` question / `1,600` history chars, `4` turns) and full UTF-16 surrogate safety. |
| **Retry Financial Idempotency** | Retrying rebuilt `history` from mutated `visibleMessages` under the old `Idempotency-Key`, risking `422 idempotency_payload_mismatch`. | Deep-frozen `ImmutableAskRetryPayload` captured **before** state mutation; transport/rate-limit/timeout retries replay byte-identical body + `Idempotency-Key`; **`422` is strictly `retry: false`** (never auto-mints a new key); `not_indexed`/`indexing`/`needs_scope` retries (`retryPayload: undefined`) honor newly attached/detached sources with a fresh UUID. |
| **Student Error UX** | Only `401` and `429` had specific messages; `400`, `413`, `422`, `503`, `504` all collapsed into `"Assistant unavailable. Please try again."`. | Authoritative `classifyAskFailure` table maps every HTTP, SSE, abort, timeout, and incomplete-stream error to actionable, non-amplifying guidance (including `Retry-After` seconds on `429`). |
| **Deadlines & Opt-In SSE Progress** | `ask/route.ts` used wall-clock `Date.now()` for route deadline/stage math; `AiAssistantView` used a `16.5 s` timeout with SSE disabled. | Genuine monotonic **`performance.now()`** deadline/elapsed accounting in `ask/route.ts` (`15 s` generation + `2.5 s` body-read), coordinated **`22 s`** client wait (`4.5 s` nominal margin), separate user-abort vs. timeout signals, and **conversation- + attempt-scoped opt-in SSE (`stream: true`)** with immediate transient citation clearing on revocation/abort/error and WCAG `aria-live="polite"`. |
| **Vercel Hobby Ledger Reconciliation** | `/api/ops/reconcile-ai-ledger` was unscheduled in `vercel.json` (which still used legacy `crons`), and `skippedBusy`/`hasMore` emitted `outcome="ok"`. | Migrated `vercel.json` from `crons` to modern **`schedules`** (`reconcile-ai-ledger` `*/15 * * * *`, `prune-telemetry` `0 3 * * *`, `jitter: 15`, `requestMethod: "GET"`, **`3,007 / 5,000`** Hobby monthly runs). Extracted `reconcile-runner.ts` with monotonic `45 s` wall budget and differentiated `ai.reconcile.runs` `outcome` (`ok` \| `skipped_busy` \| `has_more` \| `unavailable` \| `error`). |
| **Architecture Docs & Diagrams** | Stale references to `4 KB`, unscheduled reconciler, `serve_embeddings.py` as primary, and overstated prompt-only security wording. | Synced `docs/design/*` and `docs/runbooks/ai-ledger-and-reconciliation.md` to `embedding_server_v2.py` (ONNX primary) + `serve_embeddings.py` (rollback), OWASP server-fence wording, `16 KiB` contract, and Vercel Hobby `schedules`. |

---

## 2. Files Added & Updated (Slices 1–4)

### Slice 1 — Single-Source `16 KiB` Wire Contract & Monotonic Deadlines
- `src/lib/ai/ask-client-contract.ts` *(new pure, browser-safe deep module — zero `node:*` imports)*
- `src/app/api/assistant/ask/route.ts`
- `src/lib/workspace/assistant.ts`
- `docs/contracts/assistant-ask.schema.json` (v1.2)
- `scripts/test-assistant-ask.mjs` (updated `413` probe to `17,000` B, added `1,501`-char `400` check and `~6 KB` Arabic+history `200 OK` test)
- `scripts/test-ai-ask-client-contract.mjs` *(new TDD suite, registered in `package.json` `test:offline`)*

### Slice 2 — Immutable Retry, Actionable Error UX, `22 s` Timeout & Scoped SSE
- `src/components/ai/ChatProvider.tsx`
- `src/components/ai/ask.ts`
- `src/components/ai/AiAssistantView.tsx`

### Slice 3 — Vercel Hobby Schedules & Reconciliation Outcome Differentiation
- `vercel.json`
- `src/lib/ai/reconcile-runner.ts` *(new pure multi-batch sweep runner)*
- `src/app/api/ops/reconcile-ai-ledger/route.ts`
- `docs/runbooks/ai-ledger-and-reconciliation.md`
- `scripts/test-vercel-schedules-config.mjs` *(new config + concurrent multi-batch sweep TDD suite, registered in `package.json` `test:offline`)*
- `package.json`

### Slice 4 — Architecture Docs, Interactive Diagrams & Verification Report
- `docs/design/getstudy.md`
- `docs/design/getstudy-architecture.html`
- `docs/design/getstudy-ai-assistant-full-map.md`
- `docs/design/getstudy-ai-assistant-architecture.html`
- `docs/AI-ASSISTANT-HOBBY-HARDENING-REPORT.md` *(this report)*

---

## 3. Verification Matrix

| Verification Gate | Command / Harness | Result | Evidence |
|---|---|---|---|
| **Type Safety** | `npm run typecheck` | **PASSED** (`0`) | `tsc --noEmit`, 0 errors |
| **Lint** | `npm run lint` | **PASSED** (`0`) | `eslint src`, 0 errors (0 warnings in touched Slices 1–4 files) |
| **Offline Test Suite + Containment** | `npm run test:offline` | **PASSED** (`0`) | `387` passed, `0` failed, `2` skipped (live-only checks in `test-zero-pii-canary.mjs`), including 16 new TDD tests and `test-ai-containment.mjs` |
| **Production Build** | `npm run build` | **PASSED** (`0`) | `check-staging-isolation.mjs --vercel-build && next build --webpack` compiled all routes cleanly |
| **Live DB-Backed HTTP API Boundary** | `node scripts/test-assistant-ask.mjs` against ephemeral `next start` + local 87-migration Postgres 17 | **PASSED** (`0`) | Live authenticated **`~6 KB` Arabic question + 4-turn Arabic history returned `200 OK` (`evidence`)**; `1,501`-char question returned `400`; `17,000`-char payload returned `413`; full auth, scoping, cross-account isolation, corrective retrieval, and `429 Retry-After` checks passed |
| **Live SSE, Abort, Switch, Revocation & Reconcile Endpoint** | Live integration harness against ephemeral `next start` + 87-migration Postgres 17 | **PASSED** (`0`) | Verified live SSE (`verifying_sources` → Fence-1 `citations` → `generating` → verified `answer`), conversation-switch guard (`0` post-switch updates), `AbortController` disconnect + `/api/healthz` `200`, revoked session `401 sign_in_required` (`retry: false`, transient evidence wiped), and `GET /api/ops/reconcile-ai-ledger` (`404` unauth/bad token, `200 { ok: true, outcome: "ok", skippedBusy: false, hasMore: false }` with valid `CRON_SECRET`) |
| **Independent Read-Only Code Review** | Fresh reviewer subagent (`40b72544-7f33-4ad2-8472-78a44bd0ab07`) | **PASSED** | Initial review caught 1 P1 (`not_indexed`/`indexing` Retry stale-scope lock), 1 P2 (4 stale `UNSCHEDULED` doc/SVG entries), and 1 P3 doc nit; all 3 fixed, regression-tested, and independently re-verified to **`PASS`** with zero findings |
| **Mechanical Gate A Script** | `antigravity_review_gate.py` | **`UNKNOWN`** | Honestly recorded as `UNKNOWN` in this session (pre-edit baseline `step-332` was backgrounded into a `SYSTEM_MESSAGE` rather than an inline `GENERIC` step, and unrelated untracked files under `src/components/ai/variants/` changed externally during the session). |

---

## 4. Residual Operational Gates Before Production AI Activation (`NO_GO`)

1. **GitHub Actions CI (`feat/ai-assistant-hobby-hardening`):** Confirm all 5 CI jobs (`offline`, `database`, `workers`, `student-e2e`, `admin-e2e`) pass on GitHub before merging into `main`.
2. **Hosted Vercel Hobby Schedules Qualification:** Confirm scheduled `GET /api/ops/reconcile-ai-ledger` (`*/15 * * * *`, `jitter: 15`) and `GET /api/cron/prune-telemetry` (`0 3 * * *`, `jitter: 15`) deliveries succeed in isolated staging with `CRON_SECRET` and wire alerts specifically on **`ai.reconcile.runs{outcome="ok"}`** and `ai.reconcile.backlog_age_sec`. Note Vercel Hobby is intended for personal/non-commercial use and failed HTTP schedule deliveries are not automatically retried.
3. **Hosted ONNX Embedding Cutover:** Deploy and qualify `scripts/embedding_server_v2.py` (`>=2` replicas behind `/healthz` per `docs/runbooks/embeddings-onnx-cutover-and-rollback.md`), retaining untouched `scripts/serve_embeddings.py` strictly as rollback.
4. **Staged V8.3 Capabilities:** Multi-stage critics (`verify.v2`/`v3`), scientific sandbox wiring, and production async AI worker promotion remain deferred to Phase 2.

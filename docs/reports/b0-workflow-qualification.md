# PR B0 — Vercel Workflow SDK v5 Qualification & 10-Point Financial Crash-Recovery Report

**Date:** 2026-12-28
**SDK Version:** `workflow@5.13.2` (pinned exact in `package.json`, satisfies `>= 5.0.0-beta.33`)
**Target Execution Region:** `cdg1` (Paris, matching `vercel.json` `regions: ["cdg1"]` and explicit `start(..., { region: 'cdg1', experimental_retention: 0 })`)
**Production AI Posture:** Strictly **`NO_GO`** (`course_ai.v83_deployment_controls.v83_enabled = false` in `production` & `staging`; `course_ai.release_posture.production = 'NO_GO'`)

---

## 1. Toolchain & Build Compatibility Qualification

Verified with `next build --webpack` (`next@16.4.6`) + `@sentry/nextjs@11.19.0` (`routeManifestInjection: false`, `tunnelRoute: false`) + `botid@1.5.17` + `src/proxy.ts`:

| Check | Outcome | Evidence |
| --- | --- | --- |
| `withWorkflow(withSentryConfig(...), { workflows: { sourcemap: false } })` | **PASSED** | Compiled `1` workflow + `20` step units in `1.4s`; generated `/.well-known/workflow/v1/flow` & `/.well-known/workflow/v1/webhook/[token]` cleanly |
| `src/proxy.ts` matcher exclusion | **PASSED** | Excluded `\.well-known/workflow/` so Next.js 16 proxy does not intercept internal Workflow flow deliveries |
| Zero postinstall script reliance (`npm ci --ignore-scripts`) | **PASSED** | Prebuilt platform optionalDependencies compiled workflow bundles without executing postinstall hooks |
| Gated internal qualification route `/api/ops/workflow-qualification` | **PASSED** | Returns `404` (`Cache-Control: private, no-store`) unless both `GETSTUDY_WORKFLOW_QUALIFICATION_ENABLED=1` and constant-time `Bearer $CRON_SECRET` match; dispatches zero paid inference |
| Cross-service staging isolation guard (`scripts/check-staging-isolation.mjs`) | **PASSED** | Blocks `WORKFLOW_VERCEL_ENV=production`, forbidden production `WORKFLOW_VERCEL_PROJECT` IDs, and `WORKFLOW_TARGET_WORLD=vercel` without `VERCEL_DEPLOYMENT_ID` in CI/staging/preview |

---

## 2. Privacy, Pseudonymity & Regional Data Placement (Honest Disclosure)

Per Re-Audit #2 Refinement #6:
- **Pseudonymous (not anonymous) identifiers:** Workflow inputs, outputs, and errors carry **only** randomly generated UUIDs (`runId`), fixed stage names, repair generation (`0 | 1`), deployment epoch, and short status enums — enforced fail-closed by `assertPseudonymousWorkflowPayload()`. Because `runId` is mapped to an account inside our RLS-protected Supabase database (`course_ai.v83_workflow_outbox`), Workflow IDs are **pseudonymous**, not anonymous.
- **Zero student content or content-derived digests in Workflow:** Student questions, PDF quotes, OCR text, document titles, `owner_id`/`user_id`, and 64-character SHA-256 content digests (`payload_sha256`) stay exclusively inside RLS-protected Supabase (`eu-west-3`).
- **Automatic payload deletion (`experimental_retention: 0`):** All runs start with `WORKFLOW_START_OPTIONS = { region: 'cdg1', experimental_retention: 0 }` so Vercel World deletes run/step inputs, outputs, errors, and stream payloads immediately upon terminal completion. Authoritative results are checkpointed in Supabase before returning (never read via `run.returnValue`).
- **Residency caveat (no overclaiming):** While run execution, state storage, and queue dispatch are pinned to `cdg1`, Vercel Workflow SDK docs explicitly note that **hook-token routing records live in `iad1`** and **Workflow observability metadata** (run/step IDs, names, timestamps, statuses) may be processed outside `cdg1`. GetStudy therefore avoids sensitive hook payloads altogether and never claims 100% EU-only processing for external Workflow observability metadata.

---

## 3. Financial State Machine & 10-Point Fault-Injection Matrix

Paid-boundary workflow steps configure `maxRetries = 0`, acquire an atomic DB dispatch claim per immutable `(run_id, stage_name, repair_gen)` (`course_ai.v83_stage_claims`), enforce absolute persisted UTC deadlines (`v83_workflow_outbox.deadline_utc`), and commit `course_ai.settle_attempt_v2` + `checkpoint_json` atomically in one transaction.

Verified in both offline state-machine tests (`scripts/test-pr-b0-workflow-qualification-offline.mjs`) and real Postgres fault-injection & concurrency tests (`scripts/test-pr-b0-workflow-faults-db.mjs`):

| # | Injected Fault | Required Behavior | DB & Runtime Enforcement |
| --- | --- | --- | --- |
| 1 | Kill after reservation | Recover exact attempt or release unused hold (`0` leaked exposure) | `v83_reserve_stage_claim` -> `v83_claim_stage_dispatch` reuses exact `attempt_id`, or releases unused hold cleanly on expired `deadline_utc` / cancel |
| 2 | Kill after dispatch claim | Never blindly re-dispatch | `v83_claim_stage_dispatch` returns `already_claimed_uncertain` (`dispatchAllowed: false`) |
| 3 | Kill after provider receives request | Quarantine uncertainty for reconciliation | `v83_settle_and_checkpoint_stage(..., 'uncertain')` sets `uncertain_quarantined` + preserves hold |
| 4 | Kill after response, before settlement | Recover authoritative receipt if available | Late authoritative receipt settles even after `stale_sweep` quarantine and commits checkpoint atomically |
| 5 | Kill after settlement, before Workflow ack | Replay persisted outcome without double-charging | `v83_claim_stage_dispatch` returns `replay_checkpoint` (`dispatchAllowed: false`, `0` extra ledger attempts) |
| 6 | Cancel mid-flight | Complete settlement of claimed call without disclosure/publication | `v83_cancel_workflow_run` + `v83_settle_and_checkpoint_stage` settles exact spend with `disclosureAllowed: false`, `checkpointPersisted: false`; blocks next stage |
| 7 | Concurrent reconciliation sweep | Zero duplicate settlement, zero deadlocks, zero premature release | Identical canonical advisory lock order `(7151221, 1) -> (1, period) -> (2, endpoint) -> (3, user:period)` verified under parallel `Promise.all` |
| 8 | Workflow starts, ID not persisted in Supabase | Recover without duplicate provider dispatch | Lease re-claim + `v83_bind_workflow_run_id` succeeds while `unique (run_id, stage_name, repair_gen)` blocks any duplicate provider dispatch |
| 9 | Concurrent workers process same outbox record | Strictly one worker wins outbox start & stage dispatch claim | Verified with `8`-way parallel `v83_claim_outbox_start` & `6`-way parallel `v83_claim_stage_dispatch` (`1` winner each) |
| 10 | Old deployment resumes pinned run after security rollback | Live DB authorization/kill/epoch controls block disclosure & publication | `public.course_ai_admin_set_v83_deployment_control` (`aal2`, monotonic `min_deployment_epoch`) blocks old `deployment_epoch` claims & suppresses disclosure while still settling in-flight spend |

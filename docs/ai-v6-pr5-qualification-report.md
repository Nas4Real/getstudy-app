# GetStudy Conversational Core v6 — PR 5 Hosted Qualification & Release Gate Report

**Date:** 2026-12-30  
**Evaluated Production Commit (`main`):** `c3023e8` (includes PR 0 `#45`, PR 1 `#46`, PR 2 `#47`, PR 3 `#48`, PR 4 `#49`)  
**Production Vercel Deployment:** `dpl_3WzMVEtBKaiT54KJ3mq2kzSbyyHb` (`https://getstudy-app-xi.vercel.app`, status `Ready`, 0 runtime error logs)  
**Production Supabase Project:** `sxysbynbptjfefjcdoow` (`course_ai` schema, RLS-forced)  
**Release Posture:** **`CANARY`** (intentionally NOT promoted to `GO`; see §4 Honest Gate Table)

---

## 1. Delivered v6 Architecture Summary (PR 0 → PR 4)

| PR | Merge Commit | Scope Delivered | Independent Review | CI (5/5 Jobs + Preview) |
|---|---|---|---|---|
| **PR 0** (`#45`) | `21e0e3c` | 150-case screening (`bf0f5841…`) & 300-case holdout (`a6f1c437…`) real-dialogue corpora (100% unique, 0 cross-split overlap), 10 historical screenshot replays, 30 messy smoke dialogues, fail-closed `evaluateV6ConversationReleaseGates` | PASSED | 5/5 GREEN |
| **PR 1** (`#46`) | `4273871` | Unified `TurnPlan` (`turn-orchestrator.ts`), server-owned focus metadata (`last_turn_id`, `last_focus_domain`, `pending_clarification_kind`, `active_topic_ref`), `upsert_assistant_conversation_working_set_v2` expand-first migration applied to Production, composer `attach`/`inherit`/`detach` separation, multi-tab CAS conflict refresh, closed F05 no-`conversationId` history bypass, transitive history doc fencing (tuple dedup + `<= 8` SQL cap), request-local embedding memoization | PASSED (5 findings resolved) | 5/5 GREEN (50 pgTAP / 1,343 tests) |
| **PR 2** (`#47`) | `295faa3` | Multilingual FR/EN/AR/Darija `workspace_read`, overdue tasks, negation/hypothetical safety, mixed `workspace_read + tutor` split (`chat-intent-router.ts`), feature-flagged (default OFF) selective semantic intent planner (`semantic-intent-planner.ts`) through existing Studio config, kill switches, fail-closed CANARY posture, ZDR OpenRouter gateway, Fence 1 before `reserve()`, atomic ledger leaf, `after()` settlement protection | PASSED (9 findings resolved) | 5/5 GREEN |
| **PR 3** (`#48`) | `ea0d560` | Typed DST-safe `parseWorkspaceReadQuery` (`Temporal.PlainDate.toZonedDateTime`), DB `calendar_events.kind` (`university`/`exam`/`revision`), overdue & whole-token subject filters BEFORE `.limit(...)`, singular next `limit(1)`, `WorkspaceReadError` propagation (never masking DB errors as empty lists), vague attached-PDF Page 1 orientation with `document_overview_page1` disclosure cue & cover-only PDF safety | PASSED (7 findings resolved) | 5/5 GREEN |
| **PR 4** (`#49`) | `c3023e8` | Single compiled `TUTOR_V2_CONTRACT` (`structured-schema-v2.ts` → `tutor-context.ts` → `semantic-normalizer.ts`), tightened `GRAPH_INTENT_RE` (routine CS/physics/code-trace stay on compact v2; accented `Étude de fonction` & bare `Trace f(x)` preserve graph blocks), linear O(N) ReDoS-proof symbolic verifier fixes for `smoke-28` (per-clause misconception scoping, parenthetical/code handling, French elision) & `smoke-29` (NFD-safe `≠`, Greek `α > 1`, LaTeX `\ne`, spaced `|θ| < 1`), fail-closed graceful abstention-mismatch recovery | PASSED (4 findings resolved) | 5/5 GREEN |

---

## 2. Deterministic Baseline Progression (`4ddc86d` → `c3023e8`)

Executed directly on `main` (`c3023e8`) via `node scripts/eval-v6-pr0-conversation-baseline.mjs`:

| Evaluation Suite | v5.1 Baseline (`4ddc86d`) | Post-PR 4 (`c3023e8`) | Status |
|---|---|---|---|
| **10 Historical Screenshot Replays** | 3 / 10 passed (7 reproduced defects) | **10 / 10 passed (0 failures)** | **PASSED** |
| **30 Messy Multi-Turn Smoke Dialogues** | 21 / 29 offline passed, 8 failed, 1 live-only `NOT_TESTED` | **29 / 29 offline passed (0 failures), 1 live-only (`smoke-24`) `NOT_TESTED`** | **PASSED (offline)** / `NOT_TESTED` (`smoke-24`) |
| **Offline Node Verification Suite (`npm run test:offline`)** | 531 passed | **555 passed, 0 failed, 2 live skipped** | **PASSED** |
| **Database pgTAP Suite (CI Postgres)** | 50 suites | **50 suites / 1,343 tests passed + `check-database-types`** | **PASSED** |
| **Isolated PDF & Scientific Workers (CI Linux)** | Passing | **Passing (`Isolated PDF & scientific workers` green)** | **PASSED** |
| **Student & Admin Chrome E2E (CI)** | Passing | **Both green on PR `#49`** | **PASSED** |

All 7 historical screenshot defects (`replay-02`, `replay-03`, `replay-05`, `replay-06`, `replay-07`, `replay-08`, `replay-10`) and all 8 offline smoke failures (`smoke-02`, `smoke-03`, `smoke-05`, `smoke-06`, `smoke-10`, `smoke-22`, `smoke-28`, `smoke-29`) now pass deterministically.

---

## 3. Verified Live Production Infrastructure & Financial State (Read-Only Audit)

Queried directly from Production Supabase (`sxysbynbptjfefjcdoow`) and Vercel (`prj_0TWdvJZh2o741Y8ja27psDxBRx77`) on 2026-12-30:

- **Vercel Deployment:** `dpl_3WzMVEtBKaiT54KJ3mq2kzSbyyHb` (`c3023e8`), status `Ready`, build time `1m 15s`, aliased to `https://getstudy-app-xi.vercel.app`, `0` runtime error logs.
- **Active Config (`course_ai.active_configs`):** `environment = production`, `generation = 6`, `version_number = 5`, `validation_passed = true`, `activeProfile = adaptive`, `release_posture = CANARY`, `last_drift_status = drifted_blocked`.
- **Privacy & Cache Posture:** `privateResponseCacheEnabled = false`, `retrievalEpochCacheEnabled = false`, all 5 deferred capabilities (`accountWritesEnabled`, `deepRouteEnabled`, `visualRouteEnabled`, `voiceEnabled`, `memoryEnabled`) = `false`.
- **Emergency Controls:** `global_ai_disabled = false`, `external_inference_disabled = false`, `ingestion_disabled = false`.
- **Active Qualified Endpoints (v2 receipts valid until `2027-01-28`):**
  - Routine primary: `openrouter-gpt-6-luna-openai` (`openai/gpt-6-luna`, slug `openai`, `$0.10 / $0.50` per 1M tokens, `standard_zdr`, receipt `cc9cb284-1820-431e-8222-56e8f40590b3`)
  - Routine backup: `openrouter-deepseek-v4-1-flash-cloudflare` (`deepseek/deepseek-v4.1-flash-1214`, slug `cloudflare/fp8`, `$0.15 / $0.12` per 1M tokens, `standard_zdr`, receipt `2074e843-1157-4ec3-b6fd-51b99524bcca`)
  - Escalation primary: `openrouter-gpt-6-1-terra-openai` (`openai/gpt-6.1-terra`, slug `openai`, `$1.00 / $5.00` per 1M tokens, `standard_zdr`, receipt `a9b7ad12-8b3f-4732-bccb-d897b0d355a4`)
  - Escalation backup: `openrouter-gpt-6-2-sol-azure` (`openai/gpt-6.2-sol`, slug `azure`, `$2.00 / $10.00` per 1M tokens, `standard_zdr`, receipt `cc9a205e-1d32-40bd-b829-15dc875c1f60`)
- **Semantic Planner Feature Flag:** `GETSTUDY_AI_V6_SEMANTIC_PLANNER_ENABLED` defaults to **OFF** until separately benchmarked & qualified on a dedicated semantic-planner receipt.
- **Financial Ledger Integrity (`course_ai.ledger_attempts` & active holds):**
  - `19 / 19` attempts in `dispatch_state = 'settled'` (`0` `sending`, `0` `uncertain_quarantined`)
  - `0` `provider_drifts`, `0` `model_drifts`
  - `0` micro-USD in `account_active_holds` and `0` micro-USD in `pool_active_holds` (zero orphan holds)
  - Total historical settled spend across all 19 canary attempts: `69,240` micro-USD (`$0.069240`)
- **Historical 7-Day Pre-v6 Stage Metrics (`course_ai.run_stage_metrics`, N = 11 pre-PR4 canary turns):**
  - `4` verified (p50 `8,320 ms`, p95 `10,218 ms`, `$0.021995`), `2` `all_blocks_rejected`, `2` `truncated_output`, `1` `abstain_must_not_emit_blocks` (directly targeted by PR 4), `1` `external_inference_disabled`, `1` `other_fallback`.

---

## 4. Honest v6 Release Gate Verdict (NO_GO for Public Launch — Keep `CANARY`)

Per v6 §9 (`Unknown stays Unknown`; missing live evidence is never reported as `PASSED`):

| Release Gate | Required Threshold | Current Observed Evidence | Gate Status |
|---|---|---|---|
| **Explicit Page & Workspace Exactness** | 100% deterministic golden suite | `10 / 10` screenshot replays + `29 / 29` offline smoke dialogues pass (`c3023e8`) | **PASSED (offline)** |
| **Unsupported Claims / Critical Contradictions** | 0 observed in adversarial regression | `0` false passes across PR 4 verifier & adversarial suites (`smoke-27..30`) | **PASSED (offline)** |
| **Security, Privacy, RLS, Fencing & XSS** | 0 observed in mandatory faults | 50 pgTAP suites (1,343 tests), 555 offline security/fault tests, Student+Admin E2E green | **PASSED (CI)** |
| **Ledger Atomicity & Zero Orphan Holds** | 0 duplicate billing / 0 orphan holds | `19/19` settled, `0` active holds, `0` provider/model drift on Production | **PASSED** |
| **Live 300-Case Untouched Holdout + Blind Educator Review** | `>= 95%` benign across all strata (`fr`/`en`/`ar`/Darija, STEM) | Not yet executed against live Production canary with capped dedicated eval key | **NOT_TESTED (Blocks GO)** |
| **Live Routine Failure Rate & Cost/Useful Delta** | `<= 2%` paid failure; `>= 35%` cost/useful vs legacy v1 & `<=` v5.1 | Pre-v6 sample N = 11 only; post-v6 live canary cohort not yet collected | **NOT_TESTED (Blocks GO)** |
| **Live `smoke-24` (True Missing Evidence Abstention)** | Honest live abstention on missing fact | Explicitly `NOT_TESTED` offline | **NOT_TESTED (Blocks GO)** |
| **OpenRouter Verified ZDR + Production `last_drift_status`** | Account-level strict ZDR + signed v6 config drift check | Endpoints currently `standard_zdr`; `release_posture.last_drift_status = drifted_blocked` | **BLOCKED (Blocks GO)** |

### Next Required Actions Before Any Future `CANARY` → `GO` Promotion
1. Enable strict ZDR / Verified ZDR account guardrail on OpenRouter and re-qualify active endpoints with fresh v6 `prompt_contract_version` receipts (clearing `last_drift_status`).
2. Run a pre-approved, budget-capped live canary cohort covering the 30 messy smoke dialogues (including `smoke-24`) + 150-case screening + untouched 300-case holdout (`corpusSha256: a6f1c437…`) with blind educator review across FR/EN/AR/Darija and STEM.
3. Observe sustained canary health (7 days or predeclared live sample) confirming routine paid failure `<= 2%`, p95 `< 12s`, and cost/useful targets.
4. Keep `GETSTUDY_AI_V6_SEMANTIC_PLANNER_ENABLED` OFF until separately qualified on its own receipt and precision/cost benchmark.
5. Obtain explicit owner approval for all 7 GO gates and commercial-eligible hosting attestation before switching `release_posture` from `CANARY` to `GO`.

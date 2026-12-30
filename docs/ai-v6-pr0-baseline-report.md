# GetStudy Conversational Core v6 — PR 0 Baseline Audit & Reproduction Report

> **Baseline Commit:** `4ddc86ddb73a666d75dca786af33fb3049bd7609` (`main`)  
> **Captured:** 2026-12-30 (`Africa/Tunis`)  
> **Scope:** Strictly read-only / synthetic offline baseline (`$0` paid API calls, zero production mutations).  
> **Release Posture:** **`CANARY`** (unchanged; NO_GO for general public release).

---

## 1. Frozen Synthetic Evaluation Corpora (Replaced Metadata-Only Stubs)

All corpora live in `scripts/eval-v6-pr0-conversation-fixtures.mjs` and are wired into `scripts/eval-v5-pr3-controlled-matrix.mjs` (`buildStratifiedEvalDataset`). Zero live customer data is used.

| Dataset | Total Cases | Multi-Turn Dialogues | Frozen `corpusSha256` | Overlap Between Splits |
| :--- | ---: | ---: | :--- | :--- |
| **Historical Screenshot Replays** | 10 | 3 | Deterministic fixture module | N/A |
| **Messy Real-Student Smoke Suite** | 30 | 5 | Deterministic fixture module | N/A |
| **Screening Split** (`screening`) | 150 (150 unique) | 31 unique | `bf0f584105089b87405a6bbc8b92274363f92ab15a9cdf43335fb46451e88286` | **0** overlap (split-free prompt text) |
| **Release Holdout Split** (`holdout`, frozen) | 300 (300 unique) | 62 unique | `a6f1c437641f4f7f37be87980a7f4013ea2b6745952dc25e88116d937eb4f2aa` | **0** overlap (split-free prompt text) |

---

## 2. Deterministic Baseline Replay Results on `4ddc86d` (v5.1)

Executed via `node scripts/eval-v6-pr0-conversation-baseline.mjs` with fixed synthetic clock `2026-12-29T22:27:00.000Z` (`Africa/Tunis`).

### 2.1 Historical Screenshot Replay Suite (`3 / 10 PASSED`, `7 / 10 REPRODUCED FAILURES`)

| Case ID | Target PR | Baseline Status on `4ddc86d` | Observed Failure Code |
| :--- | :--- | :--- | :--- |
| `replay-01-profile-no-pdf` | Control | `PASSED` | — |
| `replay-02-profile-with-sticky-pdf` | **PR 1** | **`FAILED`** | `route_mismatch:course_tutor_expected_profile_self_query` |
| `replay-03-greeting-with-sticky-pdf` | **PR 1** | **`FAILED`** | `route_mismatch:course_tutor_expected_greeting` |
| `replay-04-page1-then-exercises` | Control | `PASSED` | — |
| `replay-05-chap6-sticky-vs-pointers-topic` | **PR 1 / PR 3** | **`FAILED`** | `sticky_chip_forced_unrelated_chapter_as_explicit_attach` |
| `replay-06-next-class-filters-exam` | **PR 3** | **`FAILED`** | `wrong_top_event:event:ev-exam-dec30` (returned Exam instead of Class) |
| `replay-07-calendar-db-error-not-empty` | **PR 3** | **`FAILED`** | `db_error_masked_as_empty_snapshot` |
| `replay-08-pas-compris-after-calendar-focus` | **PR 1** | **`FAILED`** | `local_calendar_focus_lost_fell_back_to_sticky_pdf` |
| `replay-09-detach-and-general-followup` | Control | `PASSED` | — |
| `replay-10-composer-inherit-not-attach` | **PR 1** | **`FAILED`** | `composer_sends_attach_on_inherited_chip` |

### 2.2 Messy 30-Dialogue Smoke Suite (`21 / 30 PASSED`, `8 / 30 REPRODUCED FAILURES`, `1 / 30 NOT_TESTED`)

| Case ID | Category | Language | Baseline Status on `4ddc86d` | Observed Failure Code | Target PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `smoke-02` | `workspace_calendar` | `darija` | **`FAILED`** | `intent:course_tutor_expected_workspace_read` | **PR 2** |
| `smoke-03` | `workspace_calendar` | `ar` | **`FAILED`** | `intent:course_tutor_expected_workspace_read` | **PR 2** |
| `smoke-05` | `workspace_tasks` | `fr` | **`FAILED`** | `intent:course_tutor_expected_workspace_read` | **PR 2** |
| `smoke-06` | `mixed_workspace_and_tutor` | `fr` | **`FAILED`** | `intent:workspace_read_expected_mixed` | **PR 2 / PR 3** |
| `smoke-10` | `vague_attached_doc` | `fr` | **`FAILED`** | `pages:[]_expected_[1]` | **PR 3** |
| `smoke-22` | `profile_self_query` | `fr` | **`FAILED`** | `intent:course_tutor_expected_profile_self_query` | **PR 1** |
| `smoke-28` | `adversarial_citation_laundering` | `fr` | **`FAILED`** | `f02_laundering_or_swap_not_rejected` (parenthetical example breaks `CONTRASTIVE_PAIR_RE`) | **PR 4** |
| `smoke-29` | `adversarial_domain_amputation` | `fr` | **`FAILED`** | `domain_amputation_not_rejected` (Greek `α > 1` missed by ASCII `[a-z]` regex) | **PR 4** |
| `smoke-24` | `true_missing_evidence` | `fr` | **`NOT_TESTED`** | `requires_live_llm_abstention` (explicitly unexecuted offline) | **PR 5** |

---

## 3. Read-Only Production `CANARY` State Snapshot (Inspected 2026-12-29/30)

- **Active Config:** `environment = production`, `generation = 6`, `activeProfile = adaptive`, `releasePosture = CANARY`, `configValid = true`, `reviewCurrent = true`.
- **Active Qualified Endpoints (immutable `v2` receipts valid until `2027-01-28`):**
  - Routine primary: `openrouter-gpt-6-luna-openai` (`openai/gpt-6-luna`, slug `openai`)
  - Routine backup: `openrouter-deepseek-v4-1-flash-cloudflare` (`deepseek/deepseek-v4.1-flash-1214`, slug `cloudflare/fp8`)
  - Escalation primary: `openrouter-gpt-6-1-terra-openai` (`openai/gpt-6.1-terra`, slug `openai`)
  - Escalation backup: `openrouter-gpt-6-2-sol-azure` (`openai/gpt-6.2-sol`, slug `azure`)
- **OpenRouter Account Privacy Setting:** Per-request `zdr: true` + `data_collection: 'deny'` enforced in code; account-level `zdr_required` flag currently reports `false` on `GET /api/v1/key` (must be enabled before general `GO`).
- **Ledger Reconciliation:** `GET /api/ops/reconcile-ai-ledger` running cleanly every 15 min (`200 OK`, ~540–725 ms).
- **Embeddings Breaker:** 800 ms interactive timeout + 60 s LRU breaker + `/healthz` warm-up live (~6,000 ms cold / ~119–260 ms warm).

---

## 4. Explicit Release Gate Status at PR 0 Exit

| Gate | Status | Notes |
| :--- | :--- | :--- |
| PR 0 Deterministic Failure Reproduction | **PASSED** | All 7 screenshot defects & 8 messy smoke failures reproduced deterministically (`1` live-only case marked `NOT_TESTED`) |
| Scorer Fail-Closed Hardening (`NOT_TESTED` / `BLOCKED`) | **PASSED** | Missing safety evidence / unexecuted cases no longer default to `0` / `PASSED` |
| Live 30-Case Hosted Smoke Evaluation | **NOT TESTED** | Deferred until PR 1–PR 4 changes land and dedicated capped test key is run in PR 5 |
| Live 150-Case Screening / 300-Case Holdout Paid Eval | **NOT TESTED** | Pre-approved capped test budget required; holdout remains untouched until PR 5 |
| Cross-Tenant / Revocation / Duplicate-Billing Hosted Faults | **NOT TESTED** | Offline CI fault suites pass; hosted qualification deferred to PR 5 |
| General Production `GO` | **BLOCKED** | Production remains strictly in `CANARY` |

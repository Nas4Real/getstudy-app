# GetStudy AI Core v5.1 — PR 0 Read-Only Baseline & Governance Audit Report

- **Date:** `2026-12-29`
- **Baseline Commit:** `434ef4b570a4bf45ee8bc9e531af73e7cd68528b`
- **Production Project Inspected (Read-Only):** Supabase `sxysbynbptjfefjcdoow`, Vercel `dpl_8PzTEVCkLtt1XtaUewNzmuhYgLe6` (`Ready`, `CANARY` posture)
- **Production Mutations Performed in PR 0:** **Zero.** Strictly read-only inspection per Audit Finding F08.

---

## 1. Production Ledger & Telemetry Ground Truth (`course_ai.ledger_attempts` + `run_stage_metrics`)

All 9 live settled external inference attempts (`2026-12-28 23:23 UTC` through `2026-12-29 17:39 UTC`):

| Timestamp (UTC) | Endpoint | Est In | Actual In | Est Out | Actual Out | Reasoning Tok | Settled (micro-USD) | Over-Reserve (micro-USD) | Outcome |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `2026-12-29 17:39:52` | `gpt-4o-mini` (`OpenAI`) | 2,757 | 1,525 | 1,200 | 516 | 0 | `539` (`$0.000539`) | `0` | Failed (`all_blocks_rejected`, `embed: 2502ms ok:false`) |
| `2026-12-29 17:38:44` | `gpt-4o-mini` (`OpenAI`) | 2,693 | 1,452 | 1,200 | 680 | 0 | `626` (`$0.000626`) | `0` | **Verified** |
| `2026-12-29 09:41:54` | `claude-sonnet-5.6` (`Google`) | 4,682 | 3,234 | 2,800 | 1,381 | 284 | `20,278` (`$0.020278`) | `0` | **Verified** |
| `2026-12-29 09:13:47` | `claude-sonnet-5.6` (`Google`) | 4,682 | 3,234 | 1,600 | 1,600 | 338 | `22,468` (`$0.022468`) | `0` | Failed (`truncated_output`) |
| `2026-12-29 02:27:46` | `claude-sonnet-5.6` (`Google`) | 2,682 | 3,234 | 1,150 | 1,150 | 572 | `17,968` (`$0.017968`) | **`1,104`** | Failed (`truncated_output`, pre-`+2000` Anthropic reserve buffer) |
| `2026-12-29 01:58:49` | `gpt-4o-mini` (`OpenAI`) | 2,682 | 1,459 | 1,150 | 434 | 0 | `480` (`$0.000480`) | `0` | **Verified** |
| `2026-12-29 00:21:50` | `gpt-4o-mini` (`OpenAI`) | 2,480 | 1,278 | 1,150 | 380 | 0 | `420` (`$0.000420`) | `0` | Failed (`all_blocks_rejected`) |
| `2026-12-28 23:25:27` | `gpt-4o-mini` (`OpenAI`) | 5,844 | 3,785 | 1,150 | 412 | 0 | `815` (`$0.000815`) | `0` | Failed (`all_blocks_rejected`) |
| `2026-12-28 23:23:50` | `gpt-4o-mini` (`OpenAI`) | 5,447 | 3,358 | 1,150 | 94 | 0 | `561` (`$0.000561`) | `0` | Failed (`all_blocks_rejected`) |

### Key Measured Findings
1. **Wasted Spend on Failed Runs:** Total settled spend = `$0.064155` (`64,155 micro-USD`). Spend on **failed** turns = `$0.042771` (**66.7%** of all live spend). Spend on **verified** turns = `$0.021384` (**33.3%**).
2. **Exact Anthropic v1 Schema-Compile Input Tax:** On identical page-1 prompts (`"J'ai pas compris la 1ère page"`), `gpt-4o-mini` billed `1,452` input tokens while `claude-sonnet-5.6` billed `3,234` input tokens — **`+1,782` extra input tokens** compiling the 14-field v1 union schema.
3. **Exact Root Cause of `over_reserve_incident_detected`:** Single historical run on `2026-12-29 02:27:46` (`$0.001104` over-reserve on `claude-sonnet-5.6`) before the `+2,000`-token Anthropic reserve buffer was deployed. Both subsequent `claude-sonnet-5.6` runs (`09:13`, `09:41`) recorded `actual_over_reserve_micro_usd = 0`.
4. **Legacy Zero-Cost Telemetry Rows:** Earlier `run_stage_metrics` rows prior to `record_ai_run_stage_metric_v2` show `billed_micro_usd = 0` despite real billing in `ledger_attempts`; `classifyBillingTelemetryRow()` explicitly classifies those as `unknown_billing`, never `$0` free turns.

---

## 2. Qualification Receipt & F14 Drift Governance Audit (F08)

- **Current `course_ai.release_posture` (`production`):**
  - `posture = 'CANARY'`
  - `last_drift_status = 'drifted_blocked'` (checked `2026-12-29 18:37:01 UTC` by `*/15` F14 cron)
  - `last_drift_reasons`: `qualification_receipt_missing` for all 4 baseline-seeded endpoints + `over_reserve_incident_detected` (`02:27:46` row).
- **Current Receipt Tables:** `course_ai.endpoint_qualification_receipts = 0` rows; `course_ai.endpoint_qualification_runs = 0` rows. All 4 active endpoints have `approval_status = 'approved'`, `private_data_approved = true`, `zdr_enforced = true`, `allow_data_collection = false`, `retention_policy = 'zero_data_retention'`, valid future `expires_at`, and `qualification_receipt_id = null`.
- **F08 Schema Inspection of `course_ai.endpoint_qualification_receipts`:**
  - Existing columns (`24` total): `receipt_id`, `run_id`, `endpoint_id`, `provider`, `exact_endpoint_slug`, `region_or_tier`, `safety_retention`, `model_revision`, `schema_fingerprint`, `retention_policy`, `verified_zdr_status`, `account_guardrail_id`, `byok_private_policy`, `input_nano_usd_per_token`, `output_nano_usd_per_token`, `supported_parameters`, `reasoning_behavior`, `financial_limits`, `capability_profile`, `probe_matrix_summary`, `qualified_at`, `expires_at`, `verified_by`, `digest_sha256`.
  - **Gap Confirmed (F08):** Dedicated `schema_version` and `prompt_contract_version` columns do **not** exist yet. **PR 3 must include an additive zero-downtime migration** (nullable/defaulted columns + compatibility tests) before issuing v2 receipts.
- **Strict F08 Lifecycle Separation:** PR 0 performs **Step 1 (Read-Only Inspection)** only. Steps 2–4 (paid 3-probe qualification runs under `admin_probe`, immutable receipt creation, and qualified config activation) require explicit owner approval and will never manufacture retroactive receipts.

---

## 3. Offline Paired v1 Baseline & Attachment-Indexing Honesty (`scripts/eval-v5-paired-baseline.mjs`)

- **Measured v1 Schema Tax:**
  - `TUTOR_ANSWER_STRICT_JSON_SCHEMA` (`getstudy_tutor_answer_v1`): **`1,593` chars** (`~579` estimated tokens), **`14` required fields per block**, **`38` `null` fields** emitted on a representative 4-block answer.
  - Sample 4-part payload: **`1,408` chars (v1)** vs **`496` chars (v2 target)** -> **`-64.8%` serialized characters**.
- **Deterministic Offline Baseline Suite (`17` cases across 5 separate outcome buckets):**
  - `fully_verified_grounded`: `2`
  - `correct_general_or_practice`: `1`
  - `partial_salvaged`: `0`
  - `excerpts_only_fallback`: `9` (4 expected rejections + **5 false rejections** of valid answers)
  - `syntactically_valid_but_incorrect`: **`5`** (**5 unsafe acceptances** of incorrect claims!)
  - **10 Confirmed Structural v1 Defects Reproduced:**
    1. `v1_defect_verbatim_quote_paraphrase` -> false rejection (`all_blocks_rejected:citation_quote_miss`)
    2. `v1_defect_uuid_span_id_typo` -> false rejection (`all_blocks_rejected:citation_span_unknown`)
    3. `v1_defect_cross_language_ar_from_fr_pdf` -> false rejection (`ungrounded_source_claim`)
    4. `v1_defect_cross_language_en_from_fr_pdf` -> false rejection (`ungrounded_source_claim` on non-cognate English explanation)
    5. `v1_defect_parent_passage_widening` -> **unsafe acceptance** (`academic-verifier.ts:177-194` widens narrow code citation to full parent passage)
    6. `v1_defect_citation_laundering_wrong_pointer_concept` -> **unsafe acceptance**
    7. `v1_defect_negation_amputation_ohm` -> **unsafe acceptance**
    8. `v1_defect_markdown_latex_formula_contradiction` -> **unsafe acceptance** (`$U = R/I$` in `text_block`)
    9. `v1_defect_f02_general_claim_about_pdf` -> **unsafe acceptance** (false PDF claim labeled `general`)
    10. `v1_defect_truncated_practice_discarded` -> false rejection (`truncated_output`)
- **Attachment-Indexing Honesty Verified:** `scripts/test-v5-pr0-baseline-audit.mjs` locks `retrieveAssistantEvidence()` scope/status honesty (`indexing`, `not_indexed`, and `index_failed` documents never substitute another file and return their exact indexing status); the downstream General Tutor Mode guard in `src/app/api/assistant/ask/route.ts:829-838` (ensuring `groundingContract = null` for non-ready index statuses) was verified by code inspection.

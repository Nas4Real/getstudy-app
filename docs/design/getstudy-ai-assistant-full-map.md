# GetStudy AI Assistant — Complete Architecture, Pre-Prompts, Models, Caching, Memory, Workers & Budgets

> **Source of Truth:** Extracted directly from the local GetStudy codebase (`src/app/api/assistant/ask/route.ts`, `src/lib/ai/*`, `scripts/index_pdf.py`, `scripts/embedding_server_v2.py`, `scripts/serve_embeddings.py`, `scripts/scientific_sandbox.py`, `scripts/ai-run-worker.mjs`, `vercel.json`, and `supabase/migrations/`). Production AI remains **`NO_GO`** pending hosted staging qualification.
> **Visual Blueprint & Charts (Dark-Theme SVG + PNG/PDF Export):** [getstudy-ai-assistant-architecture.html](getstudy-ai-assistant-architecture.html)
> **Status Legend:** Every subsystem below explicitly marks whether it is **LIVE-WIRED** in `/api/assistant/ask` today or **V8.3 STAGED** (implemented & unit-tested in `src/lib/ai/`, not yet wired into live `/ask`).

---

## 1. End-to-End AI Assistant Pipeline (`POST /api/assistant/ask`)

```mermaid
flowchart TD
    User["Student Browser (JSON or Accept: text/event-stream)"]
    Gate["1. Entry Gates: CSRF + JSON <=16KiB + Immutable Idempotency-Key + 15s Monotonic Deadline"]
    Auth["2. Auth & Rate Limit: auth.getUser() + consume_assistant_query (30/min fixed window)"]
    Router["3. Zero-Cost Intent Router (chat-intent-router.ts)"]

    Greeting["Greeting Fast-Path ($0, 0 optional DB reads)"]
    WsRead["Workspace Read Snapshot ($0, profiles + live tables)"]
    WsAction["Confirm-Before-Write Proposal ($0, 15m TTL, payload_sha256)"]
    WsFlow["Study Workflows ($0: timetable, exam plan, quiz, flashcards)"]

    Prefs["4. Load Memory: get_ai_tutor_preferences() + privacyEpoch"]
    Embed["5. Query Embedding: POST /embed -> embedding_server_v2.py ONNX (384d, /healthz, 500-1500ms; rollback serve_embeddings.py)"]
    FTS["Fallback: Lexical + Accent-Folded Corrective GIN"]
    Retrieve["6. Hybrid Retrieval: search_assistant_passages_scored + provenance"]
    PreGen["7. Parallel Context: buildCompactWorkspaceContextJson + list_student_scoped_memory"]
    Prompt["8. 5-Layer Prompt Compiler (tutor-context.ts, 6 Builtin Skills)"]
    Fence1["9. Fence 1 (Pre-Disclosure): verify_assistant_input_manifest (docs + sha256 + epoch)"]
    Ledger["10. Atomic Ledger: get_active_routing_state -> reserve -> claim (Mutex 7151221,1)"]
    LLM["11. OpenRouter ZDR Gateway: Primary + max 1 Backup (404/502/503 no Retry-After)"]
    Settle["12. Ledger Settle: settle_attempt (BigInt micro-USD + receipt_id)"]
    Verify["13. V1 Academic Verifier (citation + arithmetic + formula) + Fence 2 (Pre-Release)"]
    After["14. after(): record_ai_run_stage_metric + apply_detected_student_context + auto-learn"]

    User --> Gate --> Auth --> Router
    Router -->|"greeting"| Greeting
    Router -->|"workspace_read"| WsRead
    Router -->|"workspace_action"| WsAction
    Router -->|"workspace_workflow"| WsFlow
    Router -->|"course_tutor"| Prefs --> Embed
    Embed -->|"vector 384d"| Retrieve
    Embed -.->|"timeout/busy/unset"| FTS --> Retrieve
    Retrieve --> PreGen --> Prompt --> Fence1 --> Ledger --> LLM --> Settle --> Verify --> After
    LLM -.->|"429/timeout/fail"| Verify
```

---

## 2. All Models, Roles, Pricing & Approval Gates

### A. Live MVP OpenRouter Presets (`OPENROUTER_MODEL_PRESETS` in `src/lib/ai/studio-models.ts`)
All routine presets enforce **ZDR (`zero_data_retention`)**, pinned upstream host (`provider.order: [provider]`), and fit below the MVP standard cap (`3,000 µUSD` = `\$0.003` per turn). Forbidden aliases (`:free`, `:online`, `:nitro`, `:floor`, `:exacto`, `:extended`, `:batch`, `:tee`, `openrouter/auto`) are rejected fail-closed.

| Label | Endpoint ID | Model Revision | Pinned Host | Role / Class | Input (`nUSD/tok` · `$/1M`) | Output (`nUSD/tok` · `$/1M`) | Est. 1k Turns (1.8k in / 450 out) | Limits (RPM / TPM / Conc) |
|---|---|---|---|---|---:|---:|---:|---|
| **Mistral Small 3.1 24B** | `openrouter-mistral-small-3-1` | `mistralai/mistral-small-3.1-24b-instruct-2503` | Mistral (`eu-west`) | `routine_tutor` | `100` (`$0.10`) | `300` (`$0.30`) | `~$0.315` | `60 / 80k / 6` |
| **Gemini 2.5 Flash** | `openrouter-gemini-2-5-flash` | `google/gemini-2.5-flash-preview-05-20` | Google (`eu-west`) | `routine_tutor` | `150` (`$0.15`) | `600` (`$0.60`) | `~$0.540` | `60 / 80k / 6` |
| **Llama 3.3 70B Instruct** | `openrouter-llama-3-3-70b` | `meta-llama/llama-3.3-70b-instruct` | Together (`eu-west`) | `routine_tutor` | `230` (`$0.23`) | `400` (`$0.40`) | `~$0.594` | `60 / 80k / 6` |
| **DeepSeek V3 0324** | `openrouter-deepseek-v3-0324` | `deepseek/deepseek-chat-v3-0324` | DeepInfra (`eu-west`) | `routine_tutor` | `280` (`$0.28`) | `880` (`$0.88`) | `~$0.900` | `50 / 60k / 4` |
| **GPT-4.1 Mini** | `openrouter-gpt-4-1-mini` | `openai/gpt-4.1-mini-2025-04-14` | OpenAI (`eu-west`) | `routine_tutor` | `400` (`$0.40`) | `1,600` (`$1.60`) | `~$1.44` | `60 / 60k / 4` |
| **Qwen3 Embedding 8B** | `openrouter-qwen3-embed-8b` | `qwen/qwen3-embedding-8b` | DeepInfra (`eu-west`) | `embedding` (future) | `10` (`$0.01`) | `0` | — | `120 / 250k / 8` |

### B. V8.3 Late-2026 Candidate Models (`V83_CANDIDATE_MODEL_TEMPLATES` — Phase 0B Verified, `pilot_only`, `selectable: false`)
Critic independence (`validateCriticEndpointPairing`) strictly forbids same `endpointId`, same `modelFamily`, same `provider`, or same `failureDomain` between Solver and Critic.

| Role | Label | Model Revision | Provider / Failure Domain | Modality / Class | Context / Reasoning Cap | Input / Output (`$/1M`) |
|---|---|---|---|---|---:|---:|
| **`solver`** | **Qwen4 35B A3B** | `qwen/qwen4-35b-a3b-20261203` | DeepInfra (`deepinfra:qwen4`) | `vision` / `vision_tutor` | `131K` / `3,500` tok | `$0.15` / `$0.60` |
| **`critic_v2`** | **DeepSeek V4.1 Flash 1214** | `deepseek/deepseek-v4.1-flash-20261214` | Together (`together:deepseek-v4.1`) | `vision` / `decision` | `131K` / `1,800` tok | `$0.10` / `$0.40` |
| **`visual_fidelity`** | **DeepSeek V4.1 Flash 1214** | `deepseek/deepseek-v4.1-flash-20261214` | Together (`together:deepseek-v4.1`) | `vision` / `decision` | `131K` / `1,500` tok | `$0.10` / `$0.40` |
| **`proof_reviewer_v3`** | **Gemini 4 Hydrogen** | `google/gemini-4-hydrogen-20261112` | Google (`google:gemini-4`) | `vision` / `deep_tutor` | `1M` / `4,000` tok | `$1.50` / `$7.50` |
| **`embedding`** | **NVIDIA Nemotron 3.5 Embed 1B** | `nvidia/nemotron-3.5-embed-1b` | NVIDIA (`nvidia:nemotron-3.5-embed`) | `embedding` (2048d vision) | `32K` / — | `$0.04` / `$0.00` |
| **Local Offline Encoder (LIVE)** | **Multilingual E5 Small** | `intfloat/multilingual-e5-small` (`614241f6...`) | Local CPU (`HF_HUB_OFFLINE=1`) | `embedding` (384d) | `512` tok | `$0.00` |

### C. Cost-Engine Modeled Nominal Rates (`src/lib/ai/cost-engine.ts`)

| Key | Input (`$/1M`) | Output (`$/1M`) | Provider Cache Read Multiplier |
|---|---:|---:|---:|
| `qwen` | `$0.05` | `$0.36` | `1.00×` (none assumed) |
| `ds` | `$0.15` | `$0.75` | `0.10×` (`90%` discount) |
| `hydrogen` | `$1.50` | `$7.50` | `0.25×` (`75%` discount) |
| `neon` | `$3.00` | `$15.00` | `0.25×` (`75%` discount) |
| `opus` (V3 reviewer) | `$4.00` | `$20.00` | `1.00×` |
| `astra` | `$8.00` | `$40.00` | `0.50×` (`50%` discount) |

---

## 3. Pre-Prompts, 5-Layer Instruction Hierarchy & 22 Operations

### A. Live 5-Layer Prompt Compiler (`src/lib/ai/tutor-context.ts` + `gateway/protocol.ts`)
Every live `/api/assistant/ask` tutor request is compiled in a strict 5-layer hierarchy with SHA-256 skill digests and delimiter neutralization (escaping `<` / `>` as `\u003c` / `\u003e` inside JSON). *Security boundary (OWASP):* prompt role separation reduces prompt-injection risk, while server-owned Fence 1/2 read-time authorization, confirm-before-write proposals, and zero model-initiated writes enforce the actual privilege boundary.

Client wire contract (`src/lib/ai/ask-client-contract.ts`): bounded `16 KiB` (`16_384 B`) exact UTF-8 serialized JSON body, immutable deep-frozen retry payloads (never auto-minting a new `Idempotency-Key` on `422 idempotency_payload_mismatch`), `22 s` coordinated client wait paired with the server's `15 s` genuine monotonic (`performance.now()`) deadline, and conversation-scoped opt-in SSE progress/citations cleared immediately on revocation/abort/error.

```mermaid
flowchart TB
    subgraph SYS["Sent as system message (Trusted Control Plane)"]
      L1["Layer 1: system_policy — Course-grounded STEM policy, anti-injection, forbidden HTML/KaTeX, verbatim source quotes"]
      L3["Layer 3: explicit_preferences — Closed server enums ONLY: language, depth, course_first, level, mode, habits"]
      L4["Layer 4: builtin_skill — 1 of 6 SHA-256 pinned skills@1.1.0 + JSON output schema contract"]
    end
    subgraph USR["Sent as user message (Untrusted Data Plane)"]
      L2["Layer 2: current_user_intent — USER_REQUEST + optional <untrusted_student_notes> (studyGoal<=400c, studyNotes<=1200c)"]
      L5["Layer 5: untrusted_evidence — <untrusted_evidence> JSON: canonical spans (<=6 spans, <=11k chars), liveAccountReadOnly, recentConversation (<=4 turns x 400c), scopedLearningNotes (<=8 x 140c)"]
    end
    L1 --> L3 --> L4 --> L2 --> L5
```

### B. The 6 Live Built-In Tutor Skills (`BUILTIN_SKILLS` v`1.1.0`, LIVE-WIRED)

| Skill ID | Auto-Selected When | Purpose & Output Contract |
|---|---|---|
| `course_explainer_v1` | Default (`study.explain`) | Definition/intuition, derivation/example scaled to depth, 1 pitfall; raw JSON blocks (`text_block`, `formula_block`, `steps_block`, `callout_block`) with `source` / `derived` / `general` provenance. |
| `exam_rigor_v1` | `teachingMode = 'exam_rigor'` | (1) Hypotheses/notation/domain, (2) justified steps, (3) final formula + SI units/limit check, (4) 1 common-mistake warning. |
| `guided_hints_v1` | `teachingMode = 'guided_hints'` | Socratic coach: never reveals final answer unless asked, tracks `recentConversation`, gives 1–2 progressive hints + 1 diagnostic question. |
| `check_work_v1` | Student submits an attempt | Separates arithmetic slips from conceptual/domain errors, pinpoints earliest material flaw, shows corrected continuation only. |
| `concept_intuition_v1` | `teachingMode = 'concept_first'` | Physical/geometric mental model before formalism; explicitly separates intuition analogies from proof. |
| `direct_v1` | `teachingMode = 'direct'` | `<= 3` compact blocks, zero filler: exact formula, symbol legend + SI units, domain assumptions, citations. |

### C. All 22 Versioned V8.3 Pre-Prompt Operations (`V83_PREPROMPT_REGISTRY` v`8.3.2` in `prompt-registry.ts` / `prompt-templates.ts`)
Every operation computes an immutable UTF-8 SHA-256 `promptDigest` over `(operationId, skillId, version, schemaVersion, systemPromptTemplate, allowedContext, allowedTools)`. Editing any field invalidates Studio approval (`computeStudioConfigDigest`).

| Domain | Operation ID | Skill ID | Schema | Max In / Out Tokens | Max Img | Timeout | V2 Req? | Supported? |
|---|---|---|---|---:|---:|---:|:---:|:---:|
| **Workspace** | `workspace.intent` | `workspace_intent_v1` | `workspace-intent@1` | `1,200 / 256` | `0` | `8 s` | No | Yes |
| **Workspace** | `workspace.create_task` | `workspace_create_task_v1` | `task-proposal@1` | `1,600 / 320` | `0` | `8 s` | No | Yes |
| **Workspace** | `workspace.refine_task` | `workspace_refine_task_v1` | `refine-task-proposal@1` | `2,000 / 400` | `0` | `8 s` | No | Yes |
| **Workspace** | `workspace.decompose_task` | `workspace_decompose_task_v1` | `decompose-task-proposal@1` | `2,400 / 600` | `0` | `10 s` | No | Yes |
| **Workspace** | `workspace.create_session` | `workspace_create_session_v1` | `session-proposal@1` | `1,800 / 320` | `0` | `8 s` | No | Yes |
| **Workspace** | `workspace.create_exam` | `workspace_create_exam_v1` | `exam-proposal@1` | `1,800 / 320` | `0` | `8 s` | No | Yes |
| **Workspace** | `workspace.create_flashcard` | `workspace_create_flashcard_v1` | `flashcard-proposal@1` | `2,400 / 900` | `0` | `10 s` | No | Yes |
| **Workspace** | `workspace.revision_plan` | `workspace_revision_plan_v1` | `revision-plan@1` | `4,000 / 1,200` | `0` | `15 s` | No | **Locked OFF** |
| **Study** | `study.explain` | `course_explainer_v1` | `tutor-answer@1` | `6,000 / 1,200` | `2` | `20 s` | No | Yes |
| **Study** | `study.quiz` | `study_quiz_v1` | `study-quiz@1` | `6,000 / 1,500` | `2` | `20 s` | No | Yes |
| **Study** | `study.hint` | `study_hint_v1` | `study-hint@1` | `5,000 / 800` | `2` | `15 s` | No | Yes |
| **Study** | `study.summary` | `study_summary_v1` | `study-summary@1` | `10,000 / 2,000` | `2` | `25 s` | No | Yes |
| **Study** | `study.solve` | `scientific_solver_v1` | `scientific-solution@1` | `16,000 / 8,000` | `4` | `60 s` | **YES** | Yes |
| **Study** | `study.verify` | `student_work_verifier_v1` | `student-work-audit@1` | `16,000 / 6,000` | `4` | `45 s` | **YES** | Yes |
| **Doc / Ret** | `document.ocr` | `vision_page_indexer_v1` | `vision-page-index@1` | `4,000 / 1,400` | `1` | `25 s` | No | Yes |
| **Doc / Ret** | `retrieval.query` | `retrieval_query_v1` | `retrieval-query@1` | `1,000 / 200` | `0` | `6 s` | No | Yes |
| **Verify** | `verify.v2` | `independent_critic_v2` | `critic-report@1` | `24,000 / 5,000` | `4` | `60 s` | — | Yes |
| **Verify** | `verify.visual_fidelity` | `visual_fidelity_critic_v1` | `critic-report@1` | `16,000 / 3,500` | `4` | `45 s` | — | Yes |
| **Verify** | `verify.v3` | `frontier_proof_reviewer_v3` | `critic-report@1` | `32,000 / 6,000` | `4` | `90 s` | — | Yes |
| **Context** | `context.compact` | `session_compactor_v1` | `session-compact@1` | `12,000 / 1,000` | `0` | `15 s` | No | Yes |
| **Memory** | `memory.extract` | `memory_extractor_v1` | `memory-candidate@1` | `2,000 / 400` | `0` | `10 s` | No | **Locked OFF** |
| **Learning** | `learning.observe` | `learning_observer_v1` | `learning-observation@1` | `3,000 / 450` | `0` | `10 s` | No | **Locked OFF** |

---

## 4. Profiles, 13 Deciders & Budget / Ledger Workflows

### A. The 5 V8.3 AI Profiles (`PROFILE_DEFINITIONS` in `policy-compiler.ts`)
Runtime access is computed by **deny-only intersection**: `global ∩ profile ∩ account/cohort ∩ entitlement ∩ live_stop ∩ transitive_dependency_closure`. Disabling `verify.v2` automatically blocks `study.solve` and `study.verify` (zero silent downgrades).

| Profile | External LLM | Vision Solver | Independent V2 Critic | V3 Frontier Proof | Visual Embeds | Max Repairs | Default Reasoning |
|---|:---:|:---:|:---:|:---:|:---:|---:|---|
| **`lean`** | No (`$0`) | No | No | No | No | `0` | `none` |
| **`affordable`** | Yes | Yes (Qwen4 35B) | Yes (DeepSeek V4.1 Flash) | No | No | `0` | `low` |
| **`premium`** | Yes | Yes | Yes | Yes (Gemini 4 Hydrogen) | Yes (Nemotron 1B) | `1` | `medium` |
| **`adaptive`** | Yes | Yes | Yes | Escalated on `difficulty_risk >= 0.70` | Yes | `1` | `low` → `medium` |
| **`custom`** | Yes | Yes | Yes | Configurable (V2 locked) | Configurable | `1` | `low` |

### B. All 13 Intelligent Deciders (`DEFAULT_DECIDER_POLICIES` in `policy-compiler.ts`)
`intent` (`0.85`, max 1) · `scope` (`0.80`, 0) · `difficulty_risk` (`0.70`, max 1) · `skill` (`0.85`, 0) · `model` (`0.75`, max 1) · `read_extract` (`0.90`, max 1) · `retrieve` (`0.82`, max 1) · `rerank_recover` (`0.75`, max 1) · `verify` (`0.95`, max 1) · `repair` (`0.90`, max 1) · `memory_extract_use` (**disabled**, `0.95`, 0) · `tools` (`0.90`, 0) · `long_job` (`0.80`, 0). All enabled deciders default to `deterministic_first`.

### C. Route Envelopes & Atomic 6-State Ledger Lifecycle (`gateway-policy.ts` + `20261224130000`)

| Route Envelope | Hard Timeout | p95 Target | Max Rounds | Max Remote Attempts | Max Reserve / Turn | Status |
|---|---:|---:|---:|---:|---:|---|
| **`direct`** | `3 s` | `2 s` | `0` | `0` | `0 µUSD` (`$0`) | **LIVE** |
| **`discovery`** | `5 s` | `4 s` | `1` | `3` | `2,000 µUSD` (`$0.002`) | **LIVE** |
| **`standard`** | `15 s` | `10 s` | `2` | `5` | `3,000 µUSD` (`$0.003`) | **LIVE** |
| **`visual` / `deep` / `single_action` / `compound`** | — | — | — | — | Whole-workflow envelope (`course_ai.workflow_envelopes`) | **DEFERRED / STAGED** |

```mermaid
stateDiagram-v2
    [*] --> reserved: course_ai_reserve_attempt()\n[Global Mutex (7151221,1) + Cold-Miss BigInt Hold]
    reserved --> sending: course_ai_claim_dispatch()\n[Establishes single-dispatch ownership]
    reserved --> failed_unbilled: Aborted before network\n[Releases hold, backup=false]
    reserved --> released: sweep_stale_ledger_attempts()\n[Stale >90s, proves 0 dispatch]

    sending --> settled: HTTP 200 + Valid Receipt\n[Settles exact micro-USD, frees hold]
    sending --> failed_unbilled: HTTP 404/502/503 (no Retry-After)\n[Releases hold, backupAuthorized=true (max 1)]
    sending --> failed_unbilled: HTTP 429 / Retry-After\n[Releases hold, backupAuthorized=false]
    sending --> uncertain_quarantined: Timeout / Network / Corrupt Receipt\n[quarantine_reason=provider_uncertain, 0 retry,\nquarantines shared endpoint!]
    sending --> uncertain_quarantined: sweep_stale_ledger_attempts()\n[Stale >45s, quarantine_reason=stale_sweep,\npreserves hold, keeps endpoint healthy!]

    uncertain_quarantined --> settled: Authoritative late receipt\n[Allowed ONLY when quarantine_reason=stale_sweep]
    uncertain_quarantined --> settled: admin_reconcile_attempt()\n[AAL2 Admin after OpenRouter receipt check]

    settled --> [*]
    failed_unbilled --> [*]
    released --> [*]
```

### D. Modeled Monthly Economics (`cost-engine.ts` — 1,000 Users, 922,000 Messages, 109,500 Pages)

**5 User Cohorts (`V83_COHORTS`):**
`organizer` (200 users, 200 msg/mo, 20 pg, 10% cache) · `regular` (550 users, 600 msg/mo, 50 pg, 50% cache) · `intensive` (200 users, 2,000 msg/mo, 200 pg, 65% cache) · `exam_power` (30 users, 5,000 msg/mo, 600 pg, 40% cache) · `upload_heavy` (20 users, 100 msg/mo, 1,000 pg, 5% cache).
Provider credit funding fees (`5.5%` = `550 bps` or `8.0%` = `800 bps`) are tracked separately via `computeProviderFundingBreakdown`.

```mermaid
xychart-beta
    title "V8.3 Monthly Total Spend (USD) — 1,000 Users / 922K Messages"
    x-axis ["Qwen+DS", "V8.2 A", "A+Recheck", "A+2kOut", "DS Sens.", "A+Media", "Full-P", "Full-P 2k"]
    y-axis "Monthly USD ($)" 0 --> 22500
    bar [2481.48, 2647.80, 2671.38, 2699.89, 3091.73, 4046.41, 21210.27, 21495.42]
```

| Scenario (`cost-engine.ts`) | Total / Month | Per User / Month | Generation | Ingestion | Critic + Recheck | Media / Visual | V3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Qwen solver + DS critic (no Qwen cache)** | **`$2,481.48`** | `$2.48` | `$1,045.49` | `$499.32` | `$639.59` | `$193.86` | `$0` |
| **V8.2 historical expanded A** | **`$2,647.80`** | `$2.65` | `$1,576.61` | `$499.32` | `$224.18` | `$193.86` | `$0` |
| **Rechecks + 2,000 std output** | **`$2,699.89`** | `$2.70` | `$1,605.12` | `$499.32` | `$247.76` | `$193.86` | `$0` |
| **Updated A + 50% critic media (`$0.006`)** | **`$4,046.41`** | `$4.05` | `$1,605.12` | `$499.32` | `$247.76` | `$1,540.37` | `$0` |
| **Full Premium (`Hydrogen/Neon/Astra + Opus V3`)** | **`$21,495.42`** | `$21.50` | `$19,446.15` | `$559.11` | `$224.18` | `$193.86` | `$949.29` |

---

## 5. Caching Architecture (What Is Cached vs. Hard-Locked OFF)

| Layer | Implementation | Status | Scope & Invalidation / Security Invariant |
|---|---|---|---|
| **HTTP Response Cache** | `Cache-Control: private, no-store` on every `/api/assistant/*` & private page | **LIVE** | Prevents CDN/browser caching of authenticated student data. |
| **Health Probe Singleflight** | `src/app/api/healthz/route.ts` (`5 s` in-isolate TTL + in-flight promise dedup) | **LIVE** | Prevents uptime monitors from DoS-ing Postgres connections. |
| **Private Generated Answer Cache** | `DeterministicFactReuseStore.privateAnswerCacheEnabled = false as const` (`index-dedup-cache.ts`) | **HARD-LOCKED OFF FOREVER** | Student answers are never cached across or within accounts (`V8.3 F37`). |
| **Per-Owner Index Dedup (`F15`)** | `OwnerIndexDedupRegistry` (`index-dedup-cache.ts`) | **STAGED (not wired)** | Reuses indexed vectors strictly within `(ownerId, contentSha256, representationId, embeddingSpaceId, rightsVersion)` — zero cross-owner disclosure. |
| **Provider Prompt Prefix Cache (`F36`)** | `evaluatePrefixCacheEligibility` + `reconcilePrefixCacheTurn` (`index-dedup-cache.ts`) | **STAGED (telemetry live in `stream.ts`)** | Static non-private system prefix only (`staticPrefixContainsPrivateContext === false`); **always reserved at cold-miss worst-case BigInt cost**, reconciled down when `cached_tokens` billed. |
| **Deterministic Math Fact Reuse (`F37`)** | `DeterministicFactReuseStore` (`index-dedup-cache.ts`) | **STAGED (not wired)** | Exact sandbox calculation reuse keyed by `(ownerId, toolKind, toolRevision, normalizedAst, domain, units, assumptions, sourceRepId, branchId, privacyEpoch)` with BFS transitive invalidation. |

---

## 6. Memory, Personalization & Privacy Revocation Architecture

```mermaid
flowchart LR
    subgraph Tables["Postgres FORCE RLS Tables (owner_id = live_account_actor())"]
      P["public.ai_tutor_preferences\n(language, depth, course_first, academic_level,\nteaching_mode, rigor_habits, auto_learn,\nstudy_goal<=400c, study_notes<=1200c)"]
      S["course_ai.scoped_preferences\n(pref_key, summary, subject_label,\nsource_key_hash, explicit_consent)"]
      E["course_ai.owner_privacy_state\n(memory_enabled, privacy_epoch bigint)"]
      T["Tombstones: revoked_memory_events,\nrevoked_memory_sources, revoked_preference_keys"]
    end

    Chat["Chat Turn (/api/assistant/ask)"] -->|"Read"| P
    Chat -->|"Read if memoryEnabled"| S
    Chat -->|"Check epoch in Fence 1 & 2"| E
    Chat -.->|"After success: learner-signal-detector"| S
    Chat -.->|"after(): student-context-detector"| P
    Revoke["User Revokes / Clears / Disables Memory"] -->|"Synchronous epoch++ & physical delete"| E
    Revoke -->|"Insert opaque hashes"| T
    Restore["DB+Storage Restore Drill"] -->|"course_ai.reconcile_privacy_tombstones()"| T
```

- **Auto-Detection (LIVE):** `detectStudentContextFromChat` / `detectStudentContextFromWorkspace` infers academic level (`lycee` / `bac` / `prepa` / `licence` / `master` / `ingenieur`) inside `after()` unless `academicLevelSource === 'user_override'`; `detectLearnerSignal` auto-saves or suggests a memory chip only **after** a turn completes successfully (`H21`), strictly checking `p_expected_epoch` and tombstones.
- **Temporal & Adaptive Memory (STAGED):** `preference-resolver.ts` (DST-safe `@js-temporal/polyfill` partial-order precedence), `session-state.ts` (CAS-fenced working state with transitive invalidation), and `memory-adaptive.ts` are built and tested, not yet wired into `/ask`.

---

## 7. Background Workers, Sandboxes & Cron Jobs

| Component | Runtime / Container | Trigger / Queue | Concurrency & Lease Mechanics | Live Status |
|---|---|---|---|---|
| **PDF Indexer (`scripts/index_pdf.py`)** | `scripts/pdf-indexer.Dockerfile` (`python:3.13-slim@sha256:...`, `USER 65532:65532`, PyPDFium2 + Tesseract `eng+fra+ara`) | PGMQ `getstudy_pdf_index` via `claim_pdf_index_job_v3` | Token-fenced `active_index_leases` (`180 s` lease, `900 s` max cap, background `_JobLeaseRenewer` + `_BusyHeartbeatKeeper`, `<=4 MB` staged batches, `3` retries → archive DLQ). | **LIVE** (needs prod multi-replica IaC) |
| **Query Embedding Server (`scripts/embedding_server_v2.py` primary / `scripts/serve_embeddings.py` rollback)** | `embeddings-onnx.Dockerfile` (ONNX Runtime non-root) + legacy `pdf-indexer.Dockerfile` rollback (`HF_HUB_OFFLINE=1`, `intfloat/multilingual-e5-small` 384d) | HTTP `POST /embed` (`500 ms` local / `1,500 ms` remote timeout) + `GET /healthz` | Primary ONNX v2 implements `/healthz`, deadline propagation, dual token-budgeted interactive/background queues with background preemption, and startup artifact verification. Legacy `serve_embeddings.py` (`HTTP/1.0`, `BoundedSemaphore(8)`) is preserved untouched as rollback only. | **LIVE-READY** (Hosted ONNX cutover pending) |
| **Scientific AST Sandbox (`scripts/scientific_sandbox.py`)** | `scripts/scientific-sandbox.Dockerfile` (`USER 65534:65534`, `--network none --read-only --cap-drop ALL --pids-limit 64 --memory 256m --cpus 1`) | Invoked by `scientific-tools.ts` (zero `eval`/`sympify` AST whitelist: `symbolic_residual`, `ode_ic_check`, `domain_roots_check`, `unit_dimensional_check`, `numerical_tolerance_check`) | Fails closed to `inconclusive` / `timeout` (never fake `passed`). | **STAGED** (tested in Docker CI; not wired in `/ask`) |
| **Async Run Worker (`scripts/ai-run-worker.mjs`)** | Operator Node script | `course_ai_claim_run` → `course_ai_finish_run` (`600 ms` idle poll) | Attempt fencing (`1..2`), ack-only-after-commit; paired with loopback-only SSE `/api/assistant/runs/[runId]/events`. | **PROTOTYPE** (loopback fixture only) |
| **Telemetry Pruner (`/api/cron/prune-telemetry`)** | Vercel Function (`maxDuration = 60`, `45 s` budget) | `vercel.json` `schedules`: `0 3 * * *`, `jitter: 15`, `GET` (`31` runs/31-day month) | Persisted round-robin cursor across 7 tables (`5,000` rows/step, `12 s` remaining guard). | **CONFIGURED (Hobby `schedules`; hosted qualification pending)** |
| **Ledger Reconciler (`/api/ops/reconcile-ai-ledger`)** | Vercel Function (`maxDuration = 60`, `45 s` monotonic budget via `reconcile-runner.ts`) | `vercel.json` `schedules`: `*/15 * * * *`, `jitter: 15`, `GET` (`2,976` runs/31-day month; `3,007 / 5,000` Hobby quota; optional 5-min worker-host companion timer) | `pg_try_advisory_xact_lock(7151221, 2)` overlap guard; releases `reserved >90s`, quarantines `sending >45s` (`stale_sweep`, preserves `provider_uncertain` holds), `10` batches × `50` rows; differentiates `ai.reconcile.runs` `outcome` (`ok` \| `skipped_busy` \| `has_more` \| `unavailable` \| `error`). | **CONFIGURED (Hobby `schedules`; hosted qualification + `outcome="ok"` alert pending)** |

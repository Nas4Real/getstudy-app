# GetStudy AI V8.3 — Canonical Sprint Checkpoint

- **Change:** Implement GetStudy AI V8.3 Phase 0A (Sprints 0–2) on isolated branch `feat/ai-v83` per canonical master plan (`v83_implementation_plan.md`, SHA-256 `4670ba8d82a3eac9718a82dabba98551124d3cc7d4897802db011dd77fce942f`) and V8.3 spec (`GetStudy_AI_V8.3_Final_Complete_System.md`, SHA-256 `795fb8f5f66a8dd2db5c88982326324016a1dfbd20fb8ed7c1e0e3481a747a03`).
- **Task type / risk / stage:** Multi-Sprint Architecture & Feature Engineering · **Rigorous** · **Phase 0A (Sprints 0–2) Complete → Stopped at Owner Gate 0B**
- **Base / head / dirty-tree:**
  - `main`: `8e893d2b65677c62f3104fd94e459f2ab067a110` (untouched)
  - `feat/ai-v83`: Sprint 0 commit `2794075a0162a31cdee6d334c5f7c971889f725a` → Sprint 1 commit `e7fbb5a` → Sprint 2 ready for Gate A & commit
  - Pre-existing working tree carried onto `feat/ai-v83`: historical `tasks/plan.md` untouched; `getstudy-ai-docs.zip` & `getstudy-markdown-docs.zip` remain untracked and excluded from commits.
- **Release & Spend Posture:** **Production AI `NO_GO`** · **`$0` active spend** · zero external paid inference calls · zero hosted writes/migrations.
- **Completed:**
  - **Sprint 0 (`T0.1–T0.4`, committed at `2794075`):**
    - `T0.1`: Created branch `feat/ai-v83` off `main` (`8e893d2`), preserving pre-existing working tree.
    - `T0.2`: Created this single canonical checkpoint file (leaving `tasks/plan.md` byte-unchanged).
    - `T0.3`: Patched & verified V8.3 native-Windows replay bugs in scratch (`scratch/v83_audit/win_fixed/`): `WIN-02` (`portable_replays.py` POSIX key sort → 0 `SHA256SUMS` mismatches on `portable_replay/**`), `WIN-01` (`economics.py:51` isolated to exact 1-ULP MSVC vs glibc float drift on `n=100,200,300,598`, replaced with OS-independent `Decimal`).
    - `T0.4`: Executed full pre-edit Sprint 0 baseline (`typecheck` exit 0, 25 CI Node suites `149/149`, 3 assistant suites `33/33`, Python `test_crop_transport.py` `3/3`).
  - **Sprint 1 (`T1.1–T1.10`, committed at `e7fbb5a`):**
    - Fixed all 10 live defects (`BUG-01–BUG-10`), added 3 additive SQL migrations (`20261215025000`, `20261215030000`, `20261215035000`), resolved all Round-1 independent Gate A findings (`F1–F8`), verified `156/156` offline CI Node, `33/33` assistant, `3/3` Python, `157/157` PostgreSQL 17.11 pgTAP, `npm run build` (`29/29` static pages), Graphify AST seam check (`0` client→server AI edges, `0` `assistant ↔ live-tutor` cycles), and independent Round 2 reviewer `1edfc6b2` APPROVED (`0` blocking, `0` non-blocking; note: `antigravity_review_gate.py` returned `UNKNOWN` solely due to Antigravity's 10s async cutoff on `npm run typecheck`, resolved for Sprint 2 via direct `node ./node_modules/typescript/bin/tsc --noEmit` in `~6.3s` sync).
  - **Sprint 2 (`T2.1–T2.6`, implemented TDD RED→GREEN & verified locally):**
    - `T2.1` (`F73`, `F74`): Built reproducible offline Phase 0A scientific pilot harness (`scripts/eval-science-pilot.mjs`), 8 synthetic rights-cleared fixtures (`scripts/fixtures/science-pilot/{manifest.json,cases.jsonl,gold.jsonl}` covering `science-pilot/P01–P08` with `rights: {local: true, external: false, approval_ref: null}` and separate restricted `gold.jsonl` with canary tokens), standalone `ExperimentBudgetGuard` whole-experiment spend cap & append-only normalized receipt tracker (`C06` exposure accounting), paired `KEEP`/`REJECT`/`INCONCLUSIVE` comparator, and `scripts/test-ai-science-pilot.mjs` (`3/3` PASS).
      - Fixture & Run SHA-256 Digests:
        - `manifest.json`: `57009d5cc280f7fb24ac864ccc75a2274a0f9754a528ab190e804aab419e1570`
        - `cases.jsonl`: `440403e14a2497725ec2b344d992dede01f6c1d46b2a57a800fc67664aa10520`
        - `gold.jsonl`: `60035cee5ac833230f0a279532c59f912ed174ae3c4b4abbd9863ef884526c41`
        - Offline mock JSONL (`64` records: `8` cases × `4` arms `D/A/B/C` × `2` modes `oracle_page`/`end_to_end_discovery`, `gold_leakage = 0`, `$0` spend): `ecebdced539378ebc8e09750b400db8a008adf9e1ca974216763e8c3766d6c33`
      - Mock Arm A–D Paired Outcomes (protocol demonstration ONLY — synthetic mock receipts, NOT model accuracy claims):
        - Arm A (Direct Visual) vs Arm B (OCR only): `KEEP` (isolates `P02` graph/equation conflict & `P03` handwritten bilingual optics as `extraction_bottleneck_direct_visual_candidate`).
        - Arm C (OCR + Scoped Retrieval) vs Arm B (OCR only): `REJECT` (isolates `P04` end-to-end discovery miss as `retrieval_bottleneck`, cleanly separated from `oracle_page` pass).
    - `T2.2` (`F08–F12`): Extended `scripts/document_types.py` and `scripts/extract_document.py` preserving the existing footer-bearing dominant-image scan detector while adding `classify_text_math_quality(...)` (`quality_state: 'uncertain'` on PUA/replacement glyphs, `(cid:N)`/control chars, math Mojibake, dropped operators, broken fraction stacks), canonical page representation metadata (`representation_id`, `parser_revision: 'getstudy-pdfium-v2'`, `coordinate_system: 'top_left_rotated_normalized'`, `page_digest`), and strict PDF decompression bomb (`check_pdf_decompression_bounds`), pixel-area (`20 MP` / `400 MP` cumulative), page-count (`500`), and total-char bounds. Verified `47/47` local Python (`test_index_pdf` + `test_crop_transport`) AND `44/44` inside offline `--network none` Docker `getstudy-pdf-indexer:private-crop-local-test` (with live Tesseract OCR).
    - `T2.3` (`F07`, `F26`, `F27`, `F30`, `F33`): Built zero-I/O deep module `src/lib/ai/publication-gate.ts` (`ProblemSnapshot`, `DeliveryFenceState` 10-field + live-session `C04` fence, immutable `AnswerRevision` canonical SHA-256 digests, `CheckReceipt` role/scope/endpoint + distinct model-family independence + authorized original crop digest enforcement, per-block scoped badges, and independent rubric `evaluateObligationRecall`) + `scripts/test-ai-publication-gate.mjs` (passing valid multi-scope fixture, rejecting all 18+ mutated invalid states, catching incomplete obligation extraction).
    - `T2.4` (`F04`): Built zero-I/O deep module `src/lib/ai/context-budget.ts` (`evaluateJointContextPreflight` + `revalidatePostDraftCriticBudget` with zero silent truncation) + `scripts/test-ai-context-budget.mjs` (`12/12` V8.3 `C02_joint_context` cases + visual media cap + post-draft bloat refusal).
    - `T2.5` (`F27`): Added 7 deterministic V1 mathematical negative witnesses (`y'=y` vs `y'=-y`, valid ODE residual with wrong IC, membership vs completeness `x^2=1`, extraneous squared root `sqrt(x+1)=x-1`, distributional vs classical Heaviside derivative, correlation lag sign flip, quoted professor error) to `scripts/test-ai-academic-verifier.mjs`, proving V1 never grants blanket whole-proof verification.
    - `T2.6` (`F73`, `F74`): Registered `scripts/test-ai-context-budget.mjs`, `scripts/test-ai-publication-gate.mjs`, and `scripts/test-ai-science-pilot.mjs` in `.github/workflows/ci.yml` (preserving `checkCiTestRegistry()` parity in `scripts/ai-l4-readiness.mjs`) and updated checkpoint & progress reports.
- **Statistical Gate Boundaries (Normative V8.3 Reminder):**
  - **`30/30` zero misses = `~9.5%` one-sided 95% upper bound — smoke check ONLY, NOT `<=1%` reliability proof.**
  - A `<=1%` one-sided 95% bound under zero observed severe misses requires **`299` independent materially wrong checker opportunities** plus **`299` representative end-to-end attempts**.
- **Owner Gate 0B Blockers (Required Before Phase 0B Real Experiments or Sprints 3–6):**
  1. **Appoint Independent STEM Reviewers & Engineer:** Assign named `Reviewer A` (gold + obligation rubric), independent `Reviewer B` (blind high-risk grading & adjudication), and engineer. Budget reviewer capacity: **`52.8–56.8h` initial study + `99.67h` proposed high-risk extra double grading = `152.47–156.47h` total** (before rights/additional adjudication).
  2. **Rights-Cleared Real Corpus:** Provide written rights clearance (`rights.external: true`, `approval_ref`) for real student/course STEM documents (the 8 synthetic Phase 0A fixtures explicitly prohibit external egress).
  3. **Exact Endpoint, Revision, Modality, ZDR & Price Approval:** Independently verify serving revision IDs, modalities, independence (distinct model families), ZDR/zero-data-collection contracts, and current per-token/media pricing before enabling any external endpoint.
  4. **Enforceable Research Spend Authorization:** Approve bounded **`$30–50`** Phase 0B whole-experiment spend cap enforced via `ExperimentBudgetGuard` (explicitly separate from production release authorization, which stays **`NO_GO`**).
  5. **Phase 0B Architecture Decision Gate:** Run real paired Arm D→A–D pilot & 40-case dev evaluation to select the **smallest scientifically qualified architecture** before authorizing Sprints 3–6.
- **Next Safe Action:** Complete Sprint 2 full verification sweep, Graphify AST seam check, native Antigravity Gate A review (`antigravity_review_gate.py` → `PASSED`), atomic commit on `feat/ai-v83`, and **STOP at Owner Gate 0B** (`$0` spend, `Production AI NO_GO`).
- **Blockers / Limits:**
  - `supabase` CLI not on Windows PATH (DB migrations & pgTAP run directly via `docker exec supabase_db_GetStudy psql` unless user supplies CLI path).
  - Local `supabase_db_GetStudy` container currently has non-zero dev budget (`500000` micro-USD) and `external_inference_disabled=false` — do NOT dispatch any real OpenRouter requests; all tests stay offline/loopback mock (`$0` spend).
- **Decisions & Approved Scope:**
  - Owner authorized **Sprints 0–2 (Phase 0A)** local execution on `feat/ai-v83`. Sprints 3–6 remain gated behind Phase 0B Architecture Decision Gate unless separately authorized.
- **Evidence Links:**
  - Canonical plan (`30/30 PASS`): `v83_implementation_plan.md` (SHA-256 `4670ba8d82a3eac9718a82dabba98551124d3cc7d4897802db011dd77fce942f`)
  - Sprint 0 baseline log: `task-337.log` (`typecheck` 0, Node `149/149` + `33/33`, Python `3/3`)
  - Sprint 1 commit `e7fbb5a` + independent Round 2 review (`1edfc6b2`: APPROVED, 0 findings; `156/156` CI Node, `33/33` assistant, `3/3` Python, `157/157` pgTAP, `npm run build` 29/29)
  - Sprint 2 Phase 0A fixtures & offline pilot output: `manifest.json` (`57009d5c...`), `cases.jsonl` (`440403e1...`), `gold.jsonl` (`60035cee...`), offline mock JSONL (`ecebdced...`, `64` records, `gold_leakage = 0`, `$0` spend)

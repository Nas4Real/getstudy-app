# GetStudy AI progress

## 13 December 2026 — Phase L3 Slices 4–8, Supabase Flashcards & Phase L4 Slice 1 complete (local synthetic pilot)

**Local synthetic pilot only.** External inference remains disabled (`external_inference_disabled = true`, `0` approved endpoints, `$0` active spend cap). No deployment, hosted migration, account writes, local model, or paid request. The student workspace remains intact and excludes the AI assistant.

| Area | Result | Boundary |
| --- | --- | --- |
| OpenRouter gateway adapter | Hardened SSRF/origin allowlist, locked paid ZDR (`data_collection: 'deny'`, `allow_fallbacks: false`), `BigInt` micro-USD receipt parsing, uncertain quarantine, and loopback mock suite (19 scenarios). | Not imported by any student route (enforced by containment test); zero live OpenRouter calls or spend. |
| Budget controls & contention | Admission and dispatch enforce approval, cost, quotas, active revision, and stops; 26-connection parallel Postgres stress test proved zero deadlocks, zero double-spend, zero double-claim, and zero receipt races. | Real provider billing terms and reviewed production spend policy remain blocked until explicit owner approval. |
| Studio releases & four-eyes governance | Complete `/admin/ai` API + UI for drafts, validation, MFA-gated publish/rollback, kill-switches, CSV audit export, endpoint approvals, UTC budget policies, uncertain reconciliation, immutable `evaluation_runs`, and four-eyes `release_approvals` (`evaluator`-only + `aal2` + `evaluator != author`). | Only synthetic/fixture evaluations have been run; no hosted release has been authorized. |
| Retrieval | Strict `strict-pages-v2` passes 30/30 frozen synthetic dev cases (0 wrong top pages, 0 extra pages). | Lexical search still misses 8/8 separate paraphrases; requires rights-cleared French corpus (60 questions / 40 pages) before tuning dense/hybrid retrieval. |
| Tutor & account tools | Scoped course turns return verified excerpts/offsets/digests; read-only tasks/schedule snapshots honor RLS and server-verified digests. | No free-form generated answers, no account writes, and no student-facing AI UI. |
| Regression, Flashcards & L4 preflight | 684/684 pgTAP assertions (28 suites, incl. Supabase Flashcards RLS & atomic review RPC), all 21 AI/layout Node suites registered in `.github/workflows/ci.yml`, deterministic `eval-digest` & `l4-readiness` CLI (`localAutomatedPassed: true`, `goNoGo: 'NO_GO'`), `tsc --noEmit`, `next build`, `7/7` HTTP pilot scenarios, and `10/10` live Chrome Playwright E2E tests (`5/5` workspace + Flashcards CRUD, `3/3` UI entry, `2/2` `/admin/ai`). | Hosted GitHub Actions CI, hosted Supabase migration, real-document evaluation (`200/100`), ZDR legal review, off-host backup/restore drill, and owner `aal2` launch sign-off remain `BLOCKED`. |

### What to work on next

1. **Rights-cleared French academic corpus & L2 paraphrase retrieval:** Collect the rights-cleared 60-question / 40-page French academic evaluation corpus (with negative cases and nearby exercise numbers), keeping the frozen dev set intact, and benchmark hybrid/semantic retrieval against the 8/8 paraphrase gap.
2. **Phase L4 production qualification (requires explicit user approval before any spend/deploy):** Verify provider ZDR terms, run the independent 200-answerable / 100-negative labeled evaluation (`Section J`), verify hosted CI & real backup/restore drills, and obtain explicit budget + go/no-go approval before enabling any live endpoint.

See [AI implementation journal](AI-IMPLEMENTATION.md) for full slice records, replay commands, and limits.

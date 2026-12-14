# GetStudy stabilization — 14 December 2026

## Flashcard review integrity

The study screen now keeps one submission UUID and review day across retries. Practice Again clears the submission. The new record_flashcard_session RPC locks owned cards in UUID order and records a receipt per card and session in the same transaction as the existing scheduling RPC. The private table inherits access through the card and removes receipts on deletion. A retry returns current progress, including changes from subsequent sessions. A changed outcome or review day for an existing receipt is rejected.

The guarantee applies to the upgraded study screen and new RPC. Existing clients using record_flashcard_reviews retain their original behavior. Batches commit separately, so a student leaving before retry can have partial progress. No persistent offline queue was added. Receipt storage grows with completed reviews until the card is deleted.

## Verification

- Local Supabase only. Both flashcard pgTAP suites passed 45 assertions, including a retry after a failed second chunk in a 201-card session, conflicts, permissions and cleanup. Two simultaneous submissions for the same synthetic card produced one receipt and one review. The temporary fixture was removed.
- Chrome simulated a lost response after a successful commit. A retry scored once and Practice Again used a fresh ID. The local build passed TypeScript.
- The card list now indexes subjects once and computes deck statistics in one pass. The four workspace layout tests passed. A synthetic Node comparison for 5,000 cards and 100 decks produced equal counts. Median time over 25 samples after 10 warmups was 6.693 ms for the previous filtering algorithm and 0.108 ms for the new aggregation. This measures only that computation. The full collection still loads in 500-card batches.
- Updated the transitive minimatch dependency from 11.0.9 to 11.0.13. Checked both installed files and lockfile. The npm lockfile audit reported zero known advisories at check time.

## Server-side deck summaries & flashcard keyset pagination (Slice 2)

Replaced unbounded 500-card batch loading in `FlashcardsView` with three `security invoker` Postgres RPCs in additive migration `20261214140000_flashcard_pagination.sql` (backed by composite index `flashcards_owner_subject_created_idx (owner_id, subject_id, created_at desc, id desc)`):
- `get_flashcard_deck_summary(p_today date)`: single-pass `GROUP BY subject_id` returning `totalCards`, `totalDueCount`, and per-deck `{ subjectId, totalCards, dueCards, masteredCards }` under owner RLS; mapped client-side via pure `mapDeckSummary` (merging null/orphaned subjects into `General`).
- `list_flashcards_page(...)`: keyset-paginated (`(created_at, id) < (p_cursor_created_at, p_cursor_id)`, `limit p_limit + 1` lookahead, page size `50`) with server-side deck, review (`all`/`due`/`scheduled`), mastery (`new`/`learning`/`review`/`mastered`), `hideMastered`, and LIKE-escaped search filters across front, back, formula, tags, and subject name.
- `list_study_flashcards(...)`: bounded (`<= 200`, matching `record_flashcard_session` chunking) due/deck/formula/chapter/card study pool ordered `next_review_date asc, created_at desc, id desc`, ensuring `Study Due` and `Study Deck` launch complete sessions even before page 2 is loaded.

`FlashcardsView` now fetches deck summary and page 1 in parallel, debounces search (`220 ms`) with a monotonic request-sequence guard against out-of-order responses, appends subsequent pages via keyset cursor with ID deduplication, isolates post-commit summary refresh errors from saved review commits, and exposes a `Load more cards` footer in `TableFlashcardsView`.

### Slice 2 verification & benchmark

- **5,000-card / 100-deck local Postgres benchmark (rolled-back transaction):**
  - Previous unbounded full-collection fetch: **98.80 ms**, **3,082,786 bytes** (~3.08 MB payload).
  - New `get_flashcard_deck_summary` + `list_flashcards_page(50)`: **5.25 ms** (**~18.8× faster**), **42,398 bytes** (~42.4 KB payload, **~72.7× smaller**).
- **Database pgTAP:** `flashcards.test.sql` + `flashcard_sessions.test.sql` + `flashcard_pagination.test.sql` passed **69/69** assertions (`24` new pagination/summary/search/study/RLS/anon assertions). Full local pgTAP sweep ran **791/792** passing across 31 suites (the 1 expected failure is `course_ai_studio.test.sql` test 1 `"zero default admin roles"` caused solely by the temporary local `owner` role granted to `demo@getstudy.local` for `/admin/ai` preview).
- **Node & build:** `test-workspace-layout.mjs`, `test-ai-studio.mjs`, `test-ai-containment.mjs`, and `test-ai-l4-readiness.mjs` passed **18/18**; `tsc --noEmit --incremental false` and `npm run build` (`next build --webpack`) passed.
- **Live Chrome Playwright E2E (`scripts/test-clean-workspace.cjs`):** **7/7** passed, including the new 65-due-card pagination test verifying page 1 renders 50 rows while `Study Due (65)` launches a `01 / 65` session before page 2 loads, server-side LIKE-escaped search (`Bolzano 50%_`) locates a page-2 card directly, and `Load more cards` appends the remaining 15 rows cleanly.

## Account-scoped workspace caching, request deduplication & waterfall removal (Slice 3)

Eliminated sequential workspace mount waterfalls, per-tab notification polling, and redundant full-panel reloads on navigation while enforcing strict per-account isolation:
- **Account-scoped cache & deduplication (`src/lib/workspace/cache.ts`, `src/components/workspace/useResource.ts`):**
  - Added pure, zero-dependency `AccountScopedCache` (`workspaceCache`) partitioned strictly by `ownerId` (blank/empty owners bypass caching), with in-flight promise deduplication (concurrent callers share one network request), configurable fresh TTL (`30–60 s`) + stale-while-revalidate window (`5 min`), per-account LRU cap (`200` entries), monotonic key generation guards (in-flight reads started before invalidation cannot write stale data back), and monotonic account epoch guards (`clearAccount` / `clearAll` prevent pre-sign-out promises from repopulating cache).
  - Upgraded `useResource` backwards-compatibly with optional `ResourceCacheOptions` (pure React 19 state initialization, owner-switch reset, fresh-hit skip, stale-while-revalidate background refresh, and forced reload on explicit `refresh()` or `version` changes).
- **Eliminated sequential waterfalls (`src/app/(workspace)/layout.tsx`, `WorkspaceApp.tsx`, `useNotifications.ts`):**
  - `WorkspaceLayout` now bootstraps `subjects` and `profiles.time_zone` in parallel on the server using the already-authenticated `serverSupabase()` client (gracefully falling back to client fetch on transient errors), removing the blocking `Loading workspace…` client waterfall before child panels mount and eliminating the sequential `zone → countDueFlashcards` delay.
  - Replaced `window.location.search` initializers in `SubjectsView.tsx` with `useSearchParams()` so server-bootstrapped `/subjects?...` renders with zero React hydration mismatch (`#418`).
  - `useNotifications` now caches unread counts (`notifications:count` / `notifications:count:generated`, `30 s` TTL), runs `refresh_notifications` once per TTL window on `dashboard`/`notifications` (or on mutation/retry), eliminates redundant `HEAD /rest/v1/notifications` polling across non-refresh tabs, and fetches notification lists in parallel when generation is already fresh.
- **Cross-panel mutation invalidation & sign-out wipe:**
  - Wired `workspaceCache` keys and targeted `invalidateCache(...)` prefixes across `WorkspaceApp`, `DashboardPanel`, `TasksPanel`, `CalendarPanel`, `DocumentsView`, `SubjectsPanel`, `SubjectsView`, `CurriculumChapters`, `SettingsView`, `FlashcardsView`, and `SourcePicker`.
  - `WorkspaceApp` clears `workspaceCache` immediately on `signOut()` and on `onAuthStateChange` user mismatch so Account B signing in on the same tab sees zero cached data from Account A.

### Slice 3 verification

- **Node unit & containment tests:** `20/20` passed (`test-workspace-layout.mjs` includes full `AccountScopedCache` unit tests for deduplication, cross-account isolation, stale-while-revalidate, generation/epoch invalidation guards, guarded secondary writes via `captureGuard`/`setIfFresh`, error non-caching, blank-owner bypass, and LRU eviction), plus `12/12` AI Studio API/governance tests.
- **TypeScript & production build:** `tsc --noEmit --incremental false` and `npm run build` (`next build --webpack`) passed.
- **Live Chrome Playwright E2E:** `test-curriculum.cjs` + `test-ui-entry.cjs` passed **4/4** (zero hydration errors) and `test-clean-workspace.cjs` passed **8/8**, including a new live cache/isolation test proving **0** redundant `get_task_dashboard`, `list_tasks`, or `HEAD /rest/v1/notifications` requests on cached tab switches, immediate cross-panel Dashboard invalidation after completing a task on Tasks, and **0** cached data bleed after signing out Account A and signing in Account B on the same browser tab.
- **Independent review (`Final Independent Verifier (Stab S3 v2)`):** `APPROVE` (0 blockers after fixing all 5 initial findings).

## AI Studio handler refactor, PDF delivery optimization & privacy-safe observability (Slice 4)

Completed the remaining Phase 2 maintainability, PDF streaming, and observability items locally (zero DB migrations, `$0` AI spend, zero production writes):
- **Refactored oversized AI Studio API handler (`src/lib/ai/studio-api.ts`):** Split the 1,321-line monolith into a slim 140-line orchestrator + barrel (`studio-api.ts`, preserving 100% of public exports, ADM-01 fail-closed auth, and CSRF origin checks; extended student containment guards to cover `src/lib/ai/studio/*.ts`) backed by 5 cohesive domain modules under `src/lib/ai/studio/`:
  - `shared.ts` (501 lines): shared types, strict input/origin/body validators, RPC error mapper, and RFC4180 formula-safe CSV formatters.
  - `config-handlers.ts` (273 lines): revisions, draft CRUD/validation, publish, rollback, emergency controls, audit CSV export.
  - `ops-handlers.ts` (255 lines): model endpoint catalog, status transitions, UTC budget policies, uncertain reconciliation.
  - `governance-handlers.ts` (205 lines): release governance queries, immutable evaluation runs, four-eyes release approvals.
  - `analytics-handlers.ts` (202 lines): Section 9 aggregate analytics, paginated per-account ledger, usage CSV export, scoped quota/pause controls.
- **Optimized PDF delivery (`src/pages/api/assistant/sources/[documentId]/versions/[sourceVersion].ts`, `src/lib/workspace/documents.ts`, `src/lib/workspace/downloadUrl.ts`):**
  - Replaced full-buffer `Buffer.from(await response.arrayBuffer())` in `sourceFile` with native `Readable.fromWeb(...)` + `pipeline(bodyStream, res)`, streaming PDF chunks directly to the HTTP socket while separating upstream stream errors (`503` / `stream_failed`) from genuine client aborts (`499` / `client_closed`) and guarding destroyed sockets.
  - Upgraded `downloadDocument` to request short-lived (`60 s`) signed Storage URLs, validate origin + `/storage/v1/object/sign/` path and single-encode `?download=<fileName>` cleanly via `buildSafeSignedDownloadUrl` (preventing `@supabase/storage-js` UTF-8 double-encoding on French/special filenames), run a 0-byte `HEAD` preflight so missing/4xx objects surface inline errors without navigating away from the workspace, and gracefully fall back to `storage.download()` if signed/HEAD access is unavailable.
- **Privacy-safe structured observability (`src/lib/observability.ts`):** Added strictly allowlisted zero-PII structured telemetry (`buildStructuredLogEvent` / `logServerEvent` — strips free-form strings, emails, tokens, SQL text, and paths) wired into `handleAdminStudioApi` and `sourceFile` PDF delivery.

### Slice 4 verification

- **Offline Node.js test suites (15 suites):** **92/92 passed** (including all AI Studio, AI Studio API, AI Studio governance, containment, L4 readiness, PDF streaming/HEAD/abort-vs-error classification, gateway policy, OpenRouter mock, packing, request, retrieval, tutor, journal, L2 eval, and workspace layout/cache/signed-download URL suites).
- **TypeScript & production build:** `tsc --noEmit --incremental false` and `npm run build` (`next build --webpack`) passed.
- **Live Docker/Supabase & Chrome Playwright E2E:**
  - `test-admin-ai-e2e.cjs`: **2/2 passed** (ADM-01 404s + refactored `/api/admin/ai/*` RBAC across `config_editor`, `observer`, `owner`).
  - `test-clean-workspace.cjs`: **8/8 passed** (including live signed-URL native document download + `HEAD` preflight + cache/account isolation).
  - `test-course-ai.mjs`: **7/7 passed** (live HTTP `Readable.fromWeb` + `pipeline` PDF `HEAD`/Range `206` streaming, upload/export/run isolation, and `12/12` synthetic retrieval).
  - `test-ai-l2-local.mjs`: **6/7 passed** (the 1 expected failure is `CLI l4-readiness` flagging the temporary local `owner` role on `demo@getstudy.local`).
- **Independent review (`Final Independent Verifier (Stab S4 v3)`):** `APPROVE` (0 blockers).

## AI Infrastructure Reliability — Continuous Indexing Worker, Queue Telemetry, Orphan Cleanup & Documents UI (Phase 3 / Slice 5)

Completed Phase 3 document-indexing reliability locally (additive migration, `$0` AI spend, zero production writes):
- **Deadlock-safe orphaned PGMQ cleanup & reconciliation (`supabase/migrations/20261214190000_pdf_index_reliability.sql`):**
  - Added expression index `pdf_index_queue_storage_object_idx` and `document_internal.cleanup_pdf_index_queue()` (`security definer`, `FOR UPDATE SKIP LOCKED`) wired to `AFTER DELETE OR UPDATE` on `storage.objects` (alphabetically ordered before `study_documents_enqueue_pdf_index`) and `AFTER DELETE` on `public.documents`, immediately purging stale/orphaned PGMQ jobs without risking deadlocks with active publishers.
  - Added `service_role`-only `public.purge_orphaned_pdf_index_jobs()` reconciliation RPC and purged 7 pre-existing local orphaned queue messages.
- **Worker health heartbeats, job latency metrics & queue health summary (`supabase/migrations/20261214190000_pdf_index_reliability.sql`, `scripts/index_pdf.py`):**
  - Added private RLS-enabled tables `document_internal.worker_heartbeats` and `document_internal.index_job_metrics` plus `service_role`-only RPCs `claim_pdf_index_job_v2()` (exposing `enqueued_at` while preserving `claim_pdf_index_job()`), `record_pdf_worker_heartbeat(...)`, `record_pdf_index_metric(...)`, and `get_pdf_index_health()` (queue depth, oldest queued age, active worker liveness within 60 s, and 24-hour published/retry/failed counts + avg/p95 processing latency).
  - Upgraded `scripts/index_pdf.py` into a resilient continuous worker with reentrant-safe `SIGTERM`/`SIGINT` graceful shutdown, capped exponential backoff (`5s → 60s`), `http.client.HTTPException` normalization to `OSError`, fault-isolated zero-PII JSON logging and telemetry, live `"busy"` heartbeat keeper thread (`_BusyHeartbeatKeeper`) for long OCR/embedding jobs, chunked sleep heartbeats preserving `last_heartbeat` across short and long `--poll-seconds`, strict CLI validation (`--worker-id`, finite `--poll-seconds`, `--max-jobs`), and `--health` JSON inspection.
- **Live-session batched status & bounded manual retry (`supabase/migrations/20261214190000_pdf_index_reliability.sql`, `src/lib/workspace/documentIndexStatus.ts`, `src/lib/workspace/documents.ts`, `src/components/documents/DocumentsView.tsx`, `src/components/modals/DocumentDetailsModal.tsx`):**
  - Added authenticated live-session RPCs `public.get_documents_index_status(uuid[])` (bounded to `<= 50` IDs per call, enforcing `course_ai.workspace_visible(d.storage_path)`, clearing historical `failed_at` once retried/ready) and `public.retry_document_index(uuid)` (advisory-locked, capped at 3 manual retries per file generation via `document_internal.index_retry_requests`, rejecting hidden/unowned/unsupported/already-queued/already-ready documents).
  - Added compact indexing status pills (`Indexed`, `Queued`, `Indexing`, `Index failed`, `Not indexed`; hidden for non-indexable text/doc files) in `DocumentsView` via a single batched `useResource` per page with visibility-gated `8 s` polling ONLY while queued/indexing jobs exist, and live status + `Retry indexing` action inside `DocumentDetailsModal`.

### Phase 3 / Slice 5 verification

- **Database pgTAP:** **34/34** new assertions passed in `supabase/tests/database/pdf_index_reliability.test.sql` (privilege boundaries, batched status, cross-account & signed-out isolation, temporary `course_ai.uploads` visibility isolation, `NULL` `storage_version`, retry cap `3`, stale `failed_at` clearing, Storage/document delete & version-replace orphan cleanup, worker heartbeat/metrics/health); **91/91** across `pdf_index_reliability`, `pdf_index_queue`, `assistant_index_status`, and `course_ai_uploads`; **820/821** full 32-suite local sweep (sole expected failure remains `course_ai_studio.test.sql` test 1 `"zero default admin roles"` due to temporary local `owner` role on `demo@getstudy.local`).
- **Python worker & crop tests:** **40/40** passed across `scripts/test_index_pdf.py` + `scripts/test_crop_transport.py`, plus **10/10** `WorkerReliabilityTests` covering backoff, queue wait parsing, metric/heartbeat error isolation, `http.client.HTTPException` normalization, busy/long-poll/short-poll idle heartbeats, `--max-jobs`, and CLI validation.
- **Node unit/containment & build:** **21/21** passed across `test-workspace-layout.mjs`, `test-ai-containment.mjs`, `test-ai-pdf.mjs`, and `test-ai-studio.mjs`; `tsc --noEmit --incremental false` and `npm run build` (`next build --webpack`) passed.
- **Live Chrome Playwright E2E:** `test-clean-workspace.cjs` passed **9/9** (including the new end-to-end test uploading a PDF → `Queued` badge → running `index_pdf.py --worker --once` & `--health` → `Indexed` badge → simulating failed job → clicking `Retry indexing` in modal → deleting document → confirming `0` orphaned PGMQ jobs) and `test-admin-ai-e2e.cjs` passed **2/2**.
- **Independent review (`Final Independent Verifier (Stab Phase 3)`, `858f2cc0-c012-462c-a5bd-5a680afb374b`):** **`APPROVE`** (0 findings remaining after fixing all 5 initial findings + 1 idle-heartbeat follow-up regression).

## Local Security Hardening & Quality Assurance — Enforced Nonce CSP, MFA Verification, Load Benchmark & CI Browser Coverage (Phase 4 + Local Phase 1 / Slice 6)

Completed all local Phase 1 security hardening and Phase 4 quality assurance items (`$0` AI spend, zero production writes, zero new `package.json` dependencies):
- **Enforced per-request nonce Content Security Policy (`src/lib/security/csp.ts`, `src/proxy.ts`, `src/app/layout.tsx`, `next.config.ts`):**
  - Removed `Content-Security-Policy-Report-Only` and moved to enforced `Content-Security-Policy` with fresh 128-bit cryptographic per-request nonces (`crypto.getRandomValues`), `script-src 'self' 'nonce-...' 'strict-dynamic'`, zero `'unsafe-inline'` in `script-src`, zero `'unsafe-eval'` in production, HTTPS-only `upgrade-insecure-requests`, strict `API_CONTENT_SECURITY_POLICY` (`default-src 'none'; frame-ancestors 'none'`) on `/api/:path*`, and `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
  - Enabled `await connection()` in `RootLayout` so Next.js 16 dynamically nonces all framework and RSC hydration scripts on every route (including `/` and `/_not-found`), and added `/reset-password` to `PRIVATE_AUTH_PREFIXES` for consistent session cookie refresh and `Cache-Control: private, no-store`.
- **Eliminated external `api.iconify.design` leaks (`src/components/common/IconRegistry.tsx`):**
  - Fixed a real startup race surfaced by live CSP testing where `<iconify-icon>` upgraded before `@iconify-json/lucide` loaded and fired external fetches to `api.iconify.design`. Now loads `@iconify-json/lucide` first, disables Iconify's built-in HTTP API transport (`_api.setAPIModule` + `setCustomIconsLoader(() => null, 'lucide')`), and clears the cached promise on rejection so transient chunk errors can retry cleanly.
- **Security, admin MFA (`aal1` vs `aal2`), concurrent load & expanded CI browser coverage (`scripts/test-security-hardening.mjs`, `scripts/test-workspace-benchmark.mjs`, `scripts/test-ui-entry.cjs`, `scripts/test-clean-workspace.cjs`, `scripts/test-admin-ai-e2e.cjs`, `.github/workflows/ci.yml`):**
  - Added `scripts/test-security-hardening.mjs` (unit CSP checks + live HTTP rotating-nonce/security-header verification + live `aal1` owner MFA step-up rejection proving `course_ai_admin_set_budget_policy` and `course_ai_admin_upsert_endpoint` return `step_up_required` even with `p_step_up_confirmed: true`).
  - Added `scripts/test-workspace-benchmark.mjs` running 30 concurrent authenticated RPC calls across 2 seeded accounts (`get_flashcard_deck_summary`, `list_flashcards_page`, `get_documents_index_status`, cross-account `retry_document_index`) verifying zero cross-account leakage and bounded p95 latency (**95–120 ms** locally).
  - Wired `page.exposeFunction('__reportCspViolation', ...)` across `test-ui-entry.cjs`, `test-clean-workspace.cjs`, and all 3 admin role pages in `test-admin-ai-e2e.cjs`, plus a live inline `<img onerror=...>` XSS-blocking assertion on `/`.
  - Expanded `.github/workflows/ci.yml` to run `test-security-hardening.mjs` (offline + live), `test-workspace-benchmark.mjs`, and all 4 Chrome Playwright E2E suites serially (`--test-concurrency=1`, pinned `playwright@1.59.1` installed with `--ignore-scripts`).

### Phase 4 / Slice 6 verification

- **Offline Node suites (18 suites):** **104/104 PASSED** (including `test-security-hardening.mjs`, `test-ai-containment.mjs`, `test-ai-l4-readiness.mjs`, and `test-workspace-layout.mjs`).
- **Live HTTP security, CSP & MFA suite (`test-security-hardening.mjs`):** **6/6 PASSED** (rotating 128-bit nonces, enforced CSP, no Report-Only header, `Permissions-Policy`, `aal1` `step_up_required` rejection).
- **Concurrent 2-account load & isolation benchmark (`test-workspace-benchmark.mjs`):** **PASSED** (30 concurrent calls, 0 cross-account leaks, **p95: 95–120 ms** across deck summary, flashcard page, batched document status, and cross-account retry denial).
- **Dependency audit, TypeScript & production build:** `npm audit --audit-level=high` (**0 vulnerabilities**), `tsc --noEmit --incremental false`, and `npm run build` (`next build --webpack`) **PASSED**.
- **All 4 live Chrome Playwright E2E suites (`--test-concurrency=1`, exact CI command):** **15/15 PASSED** (`test-ui-entry.cjs` **3/3**, `test-curriculum.cjs` **1/1**, `test-admin-ai-e2e.cjs` **2/2**, `test-clean-workspace.cjs` **9/9**) with **zero** CSP violations and verified inline XSS blocking.
- **Fresh independent read-only review (`Final Independent Verifier (Stab Phase 4)`, `e5e94136-b253-4028-9332-3b3089d12419`):** **`APPROVE`** (0 findings remaining after fixing all 5 initial findings).

## Rollout and outstanding work

Apply additive migrations `20261214030000_flashcard_sessions.sql`, `20261214140000_flashcard_pagination.sql`, and `20261214190000_pdf_index_reliability.sql` before publishing the client and upgraded worker. Check authenticated review, retry, pagination, study launch, signed-URL PDF download, streaming PDF reader range framing, document indexing status/retry/delete cleanup, worker `--health`, enforced nonce CSP (confirming zero browser violations), and tab-switch cache/sign-out isolation on staging. For rollback, restore the previous client/worker and retain the additive schemas. No production deployment or hosted migration was authorized.

**All local stabilization work (Phases 1–4) is complete.** Remaining external/account-level Phase 1 items require explicit user action/authorization: rotating any previously shared credentials (including the temporary OpenRouter test key), enabling GitHub `main` branch protection + required CI + secret scanning/Dependabot, and verifying hosted Supabase/Vercel production security and admin MFA (`aal2`) enrollment. Phase 5 (AI features — hybrid retrieval, multimodal scanned/handwritten PDF indexing, OpenRouter routing/generation, academic verification, memory & account tools) is ready to begin once authorized.

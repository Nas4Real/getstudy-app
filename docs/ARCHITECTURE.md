# GetStudy backend kickoff

> **Current Status (21 December 2026):** All student workspace modules — Alula landing (`/`), Auth (`/login`), Onboarding (`/onboarding`), Splash (`/splash`), Dashboard, Calendar, Tasks, Subjects, Documents, Supabase-backed Flashcards (`public.flashcards`), Notifications, and Settings — plus the local `course_ai` L0–L3 pilot and Core Engineering Improvements (`Batches 1–8`) are verified locally (`39` pgTAP suites / `1,107` planned assertions, `50` offline Node suites / `283/283` passing, `14/14` student Chrome Playwright E2E tests, `$0` spend, Core weighted score `8.68/10`). The internal `/admin` dashboard remains paused (`4/10` readiness, `H1–I3` deferred) and hosted cloud deployment + Production AI `NO_GO` approval remain pending owner sign-off. See [AI-PROGRESS.md](AI-PROGRESS.md) and [AI-V83-DEPLOYMENT-TOPOLOGY.md](AI-V83-DEPLOYMENT-TOPOLOGY.md) for current contracts and verification records.

**Original kickoff note:** Next.js is the confirmed web framework and Supabase is the confirmed backend platform. GetStudy is provisionally a medium project because planning, curriculum, study tools, and personal data share one student workspace. Authentication and ownership enforcement require Rigorous assurance before real accounts are connected.

The [UI product brief](../../GetStudy-UI/PRODUCT.md), [frontend handoff](../../GetStudy-UI/docs/FRONTEND_HANDOFF.md), and [UI types](../../GetStudy-UI/src/types/index.ts) describe the current prototype. The interface is evolving, so this design takes the student workflows and their data relationships as the starting point.

## Architecture

Use Next.js App Router with React and TypeScript. The existing Vite project is the UI prototype and the source for porting its React components and Tailwind styles. Use Supabase Auth for accounts and sessions and Supabase Postgres for application data. Use `@supabase/supabase-js` and `@supabase/ssr` for browser and server clients with cookie-based sessions. User-scoped queries use the project's publishable key and the student's session so PostgreSQL policies apply in both environments. The first release assumes one private workspace per account, with records owned by the Supabase Auth user ID. Shared classrooms, teacher roles, collaboration, and web hosting remain open decisions.

Keep academic constraints and multi-record transactions in PostgreSQL. Store document bytes in private Supabase Storage. Add server-side functions when a workflow needs provider secrets or external calls, such as the AI assistant. Add background processing when reminders or file processing need retries.

The signed-in workspace uses a shared App Router layout and separate page entry points for each section. The layout keeps navigation, account state, subjects, and the workspace time zone available across section changes. Each page verifies the session before rendering. Feature reads refresh after their own writes. Settings and Subjects refresh the shared data they change.

### Stack decision

Keep Next.js App Router and Supabase. The realistic alternative was Next.js with Firebase Authentication, Cloud Firestore, and Cloud Storage for Firebase. Firebase gives us managed sign-in, private files, document transactions, and offline support. For GetStudy, PostgreSQL lets us enforce same-student and same-subject links, update tasks and subtasks atomically, and query calendar and mastery data from related tables. Firestore could support those workflows with a different document model and more application logic and Security Rules for relationship integrity. Supabase also lets us carry forward the existing SQL migrations, typed API calls, and local isolation tests. The differentiator is how GetStudy's data relates, rather than provider scale claims. [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) · [Firestore data model](https://firebase.google.com/docs/firestore/data-model) · [Firestore transactions](https://firebase.google.com/docs/firestore/manage-data/transactions) · [Firestore Security Rules](https://firebase.google.com/docs/firestore/security/rules-conditions)

### Authentication and student isolation

- Start with email and password. Confirm the email before issuing a session, require at least 12 characters, and support recovery by email. Anonymous sign-in stays disabled. Google sign-in and school SSO are later product decisions.
- Use `@supabase/ssr` browser and server clients with cookie-based sessions and PKCE. The Next.js auth callback exchanges the one-time code with the verifier from the initiating browser. Use separate allow-listed destinations for confirmation and recovery. Verify claims in protected server entry points, and keep authenticated responses out of shared caches. [Supabase SSR](https://supabase.com/docs/guides/auth/server-side/creating-a-client) · [Password-based Auth](https://supabase.com/docs/guides/auth/passwords)
- Use the Supabase Auth user UUID as the owner ID. All normal requests carry the student's session, including requests made from Next.js server code. RLS, explicit grants, composite foreign keys, and private Storage policies enforce isolation in the backend. Client route guards and user-editable metadata are never used to grant data access. The publishable key can be used in both browser and server clients.
- Use Supabase sign-out to revoke refresh sessions within the selected scope. Previously issued access JWTs can remain usable until expiration. Before enabling real accounts, configure and verify HTTPS redirect URLs, production email delivery, and the hosted grants, RLS, and private Storage policies against two test accounts. [Supabase sessions](https://supabase.com/docs/guides/auth/sessions)

| Module | Records and behavior |
| --- | --- |
| Identity and preferences | Account identity mapping, profile, IANA time zone, notification preferences. It supplies verified user context to other modules. |
| Curriculum | Subjects and chapters, including color, difficulty and mastery. Add syllabus topics when their editing and progress rules are clear. |
| Tasks | Assignments, priorities, due dates, completion and ordered subtasks. Task lists and dashboard queries read these records. |
| Calendar and exams | Classes, revision blocks and exams share a calendar event. Exam events can store a coefficient, allowed materials, and format guidelines, and can link to chapters under the same subject. Define recurrence and timetable import rules before connecting those features. |
| Flashcards | Decks, cards, review history and scheduling. A review updates card due state and appends a review record in one transaction. Store math content as text for the UI to render with KaTeX. |
| Documents | Nested folders and subject links in PostgreSQL. A private bucket stores the bytes. The authenticated owner can download the file. The library shows documents once their files exist. |
| Notifications | In-app inbox, read state, reminder preferences, and deduplicated academic reminders generated on app refresh. Add background delivery when channel and scheduling requirements are clear. |
| AI assistant | Conversation and proposed actions. A confirmed action uses the same task or calendar operation as the corresponding form, with the same validation, ownership checks and retry protection. |

The dashboard is a read view over tasks, calendar, and later flashcards. It does not maintain a separate copy of those records. Google Drive can be designed as an optional integration once the product decides whether to import files, export them, or synchronize them.

### Shared rules

- Generate stable IDs in the database. Reference subjects and chapters by ID and return display data where the UI needs it. Derive ownership from the authenticated session and enforce same-owner relationships with database constraints.
- Make Data API exposure explicit. Grant only the tables and operations the frontend needs, enable row-level security on all exposed tables, and scope read and write policies to the authenticated owner. Restrict execution of exposed database functions to their intended roles and use caller permissions. Keep Supabase secret and service-role keys server-side.
- Keep assignment due dates as `YYYY-MM-DD` calendar dates. Store timed events as instants and retain the event time zone where local scheduling semantics matter. Resolve the dashboard day using the user's configured time zone. Clarify recurrence and daylight-saving behavior before importing recurring schedules.
- Validate inputs in database operations and enforce data integrity with PostgreSQL constraints. Define how the frontend maps validation errors to fields. Treat missing and inaccessible task IDs the same way.
- Create or edit a task and its subtasks in one transaction. When adding bulk imports, reminder delivery, or confirmed AI actions, define retry and duplicate handling for each operation.
- Use artificial fixtures in local development. Before real accounts, verify session handling and cross-account access against a real test database. Keep private records out of request logs and error traces.

## First integration — subjects and tasks

This gives the task form, task list, and dashboard one shared source of data. The form can create its subject records. See the [backend README](../README.md) for local setup and the Supabase calls:

| Operation | UI use |
| --- | --- |
| Subject reads and creation | Populate the subject picker and create an option for the workspace. |
| Task list | Filter by subject, completion state, and inclusive due date, with stable pagination. Return the workspace date and whole-workspace pending and completed counts independently of the filters and current page. The UI uses the workspace date to group tasks as overdue, today, or later. |
| Task details and mutations | Open details, complete or delete a task, and use database functions for atomic creation or edits that include subtasks. Existing subtasks are addressed by ID. |
| Dashboard query | Read today's tasks and task-derived counts using the same workspace date as the task list. The Classes and Exams & Tests widgets get their data in the calendar slice. |

The database tests exercise `save_task`, `list_tasks`, and `get_task_dashboard`. `list_tasks` returns `items`, `workspaceDate`, `pendingCount`, and `completedCount`. The dashboard uses the same date and counters and returns the day's task rows in `todayTasks`. The workspace time zone defaults to UTC until the student sets one.

A create-task request takes `title`, `subjectId`, `dueDate`, and `priority` (`high`, `medium`, or `low`). It also accepts an optional `description` and ordered `subtasks` with a `text` field. The response adds server IDs, completion state, and timestamps. A frontend adapter can map priority labels, subject colors, and date formatting to the current view types. Load the subject list before allowing submission and wait for the saved response before updating shared views or showing success.

Acceptance for the first integration:

1. A student can create a subject and a task with subtasks, then reopen the task after a reload with the same IDs, ordering, and completion state.
2. Editing, completing, and deleting a task updates both the task list and the dashboard. A due date remains the selected calendar date when rendered in different browser time zones.
3. Invalid submissions return form-ready errors and leave no partial task or subtask rows. A second account cannot read, edit, delete, or link to another account's records.
4. Due-date filters include both bounds. Task grouping and the dashboard use the same workspace date, including when it differs from UTC. Filtering or paging the task list preserves the whole-workspace counters.

## Delivery order

1. Set up a local Supabase environment, define the sign-in flow, and implement subjects and tasks with migrations, generated TypeScript types, and tests for transactions and cross-account isolation.
2. Add calendar events and exam details. Define the timetable file format and recurrence behavior before connecting the import UI.
3. Add chapter tracking.
4. Add private document uploads, then the in-app inbox and reminder preferences. Design Google Drive once the expected file workflow is known.
5. Add flashcards and reviews. Choose and test the scheduling policy against the UI's four review ratings.
6. Connect the AI assistant to the task and calendar operations already in use.

The immediate coordination point is the authenticated Next.js integration. Use the backend README before replacing fixtures. Record the hosted Supabase project, curriculum seeding, and sharing decisions when they affect a delivery slice.

## Operational Observability & Proposed Alert Thresholds

Server and worker telemetry uses strictly allowlisted, zero-PII structured JSON records (`src/lib/observability.ts`, `scripts/index_pdf.py`). Records never include emails, prompts, student text, cookies, raw URLs, or API keys.

- **Outcome taxonomy:**
  - `denied`: expected authorization or rate-limit rejection (`401`, `403`, `429`).
  - `timeout`: request or extraction deadline exceeded (`504`, `extract_timeout`).
  - `unavailable`: upstream database, auth, or storage dependency failure (`503`, `connection_error`, `http_5xx`).
  - `recovered`: transient worker failure streak cleared (`pdf_worker_recovered`).
- **Correlation & queue telemetry:** Assistant API requests emit `correlationId` (matching `X-Request-Id`) and `durationMs`. PDF worker jobs emit `correlation_id`, `queue_wait_ms`, `process_ms`, `attempt`, and `retry_total`.
- **Proposed alert thresholds (subject to release owner review before hosted launch):**
  - Assistant API (`scope="assistant.ask"`): alert if `outcome in ("timeout", "unavailable")` exceeds **2%** of requests over a 5-minute window (minimum 20 requests), while keeping `outcome="denied"` separate from outage paging.
  - PDF Worker (`scripts/index_pdf.py`): alert if `pdf_worker_poll_error` reaches `consecutive_errors >= 3` without a subsequent `pdf_worker_recovered`, or if median `queue_wait_ms > 60_000` (60s) over 5 minutes, or if `outcome="failed"` exceeds **10%** of completed jobs over 15 minutes.
  - Database schema & type drift: CI runs `node scripts/check-database-types.mjs` on every push/PR; any missing table, column, or authenticated RPC fails the `database` job immediately.

## Account Export Specification & Data Category Mapping (`J1`)

- **Intended audience & access gate:** Authenticated student owners enrolled in the local loopback fixture workflow (`POST /api/assistant/account/export` -> `public.course_ai_account_export(p_after)` -> `course_ai.account_export`). Access remains strictly gated by:
  1. Server loopback gate in `src/lib/ai/evidence.ts` (`GETSTUDY_AI_FIXTURE_ORIGIN` loopback origin, `NEXT_PUBLIC_SUPABASE_URL === 'http://127.0.0.1:55421'`, `!process.env.VERCEL`, matching `Host` + `Origin`, `Sec-Fetch-Site !== 'cross-site'`).
  2. Database gate in `course_ai.actor()`: requires an active `auth.sessions` row and server-managed `raw_app_meta_data.getstudy_ai_fixture = true`. Self-claimed metadata, revoked sessions, `anon`, and `service_role` callers are rejected.
  3. Bounded output: keyset cursor pagination (`<= 100` records/page) and a strict `1 MiB` (`1,048,576` bytes) JSON budget per page (`413 record_too_large` on a single oversized record). Production self-service portability export remains a separate release-owner decision.

| Data category | Source table(s) | Export disposition | Rationale / separate path |
| --- | --- | --- | --- |
| Account identity & timezone | `auth.users` (`id`, `email`, `full_name`), `public.profiles` (`time_zone`) | **Included** (`account`) | Core student identity. Excludes password hashes, `raw_app_meta_data`, arbitrary `raw_user_meta_data`, `auth.sessions`, and JWT/refresh tokens. |
| Curriculum & planning | `public.subjects`, `public.chapters`, `public.tasks`, `public.subtasks`, `public.calendar_events` (including `notes`), `public.exam_chapters`, `public.notifications` | **Included** (`records.*`) | Student-owned academic planning data and session notes, strictly filtered by `owner_id = actor_id`. |
| Flashcards & study history | `public.flashcards` (`mastery`, `streak`, `review_count`, `correct_count`, `next_review_date`, `note`, etc.) | **Included** (`records.flashcards`) | Carries student cards and spaced-repetition study progress. `flashcard_internal.review_receipts` is **Excluded** (internal idempotency dedupe receipts only). |
| Documents & attachments | `public.document_folders`, `public.library_documents` (`documents`), `public.chapter_documents`, `public.event_documents` | **Included (metadata + links)** (`records.*`) | Includes visible workspace documents and direct/chapter attachments. Excludes raw `storage_path`, unfinalized/hidden staging uploads without an active source, and raw binary PDF bytes (**Separate path:** `course_ai_export` / `course_ai_file` per document version). |
| Preferences & consent records | `public.notification_preferences`, `public.ai_tutor_preferences`, `course_ai.owner_privacy_state` (`memory_enabled`, `updated_at`), active `course_ai.scoped_preferences` (`pref_key`, `pref_value`, `explicit_consent`, `created_at`) | **Included** (`notification_preferences`, `ai_tutor_preferences`, `privacy_consent`, `records.scoped_preferences`) | Surfaces active user preferences and memory consent state. Excludes revoked, disabled, or stale-epoch memory rows, internal `privacy_epoch`, `seq`, and opaque cryptographic hashes (`*_hash`, `payload_digest`). |
| Assistant runs & proposals | `course_ai.runs` (with verified citations), `course_ai.run_jobs` | **Included** (`records.runs`, `records.run_jobs`) | Student-initiated runs on active document versions. `public.ai_action_proposals` is **Excluded** (15-minute ephemeral confirmation drafts with `payload_sha256`/`client_request_id`; confirmed actions already appear in `tasks`/`calendar_events`/`flashcards`). |
| Retained audit, billing & tombstones | `course_ai.admin_audit_events`, `course_ai.admissions`, `course_ai.ledger_attempts`, `course_ai.account_quotas`, `course_ai.retirements`, `course_ai.revoked_*`, `document_internal.*` | **Excluded (retained internal records)** | Retained separately for security audit, billing reconciliation, and fail-closed restore tombstoning. Contains zero recoverable student prose and is never exposed in student JSON exports. |

## Migration History Rehearsal & Pre-Repair Procedure (`B1` / `B2`)

- **Read-only Drift Inspection (`B1`):** `node scripts/check-schema-drift.mjs` compares disk migrations in `supabase/migrations/` (with SHA-256 checksums) against `supabase_migrations.schema_migrations` and key catalog objects without mutating persistent state.
- **Disposable Clean-vs-Upgrade Rehearsal (`B2`):** `node scripts/rehearse-migration-upgrade.mjs` boots an isolated disposable Supabase stack (`project_id = "gsb2rehearsal"`, non-colliding `5642x` ports, destroyed on exit) and proves equivalence between:
  - **Path A (Clean Install):** Applies all `66` disk migrations from scratch and runs `supabase test db` (`39` files, `1,104/1,104` pgTAP assertions passed on 21 Dec 2026).
  - **Path B (Upgrade from 56-Entry Legacy State):** Resets to the `62`-migration baseline, deletes the `6` historical `20261215025000`–`20261215050000` ledger rows (`56` recorded), creates a custom-format `pg_dump -Fc` backup and restores it with `pg_restore --exit-on-error` into a fresh scratch database (`56` ledger rows, sentinel data, and `0` catalog diffs verified), runs behavioral pgTAP checks covering all `6` historical versions (`ai_memory_and_proposals.test.sql`, `course_ai_ledger.test.sql`, `course_ai_workflow_envelopes.test.sql`, `course_ai_retention.test.sql`, `course_ai_studio_ops.test.sql`) BEFORE history repair, records only the `6` verified ledger entries, applies the `4` append-only forward migrations (`20261220120000`–`20261220123000`), and verifies **`0` catalog diffs** (`51` tables, `4` views, `51` RLS/FORCE RLS entries, `5` schema ACLs, `57` table/view ACLs, `80` column ACLs, `498` columns, `365` constraints, `131` indexes including `pgmq`, `24` triggers and `28` policies including `storage.objects`, `232` functions with ACLs, `66` recorded versions) plus `39/39` pgTAP files (`1,104/1,104` assertions passed).
- **Persistent Database Rule:** Never auto-repair `supabase_migrations.schema_migrations` on a persistent developer or production database. Before any operator-approved history repair, capture a verified `pg_dump` backup, confirm behavioral parity of the existing objects, and apply only append-only forward migrations for new schema changes.

## Tested Local Capacity Envelope & SQL Query Plans (`D3`)

Measured on **21 Dec 2026** (`Intel Core i5-11400H @ 2.70GHz`, 12 logical cores, `15.7 GB` RAM, Windows + Docker Desktop `29.8.1`, Node `v24.18.1`, local Supabase Postgres `17.11`) via `GETSTUDY_BENCH_TIERS=2,10,25 node --test scripts/test-workspace-benchmark.mjs`. Each synthetic account was seeded with `5` subjects, `150` flashcards (`90` due), `30` calendar events, `60` notifications, and `6` uploaded PDFs (`150` queued PDF index jobs at 25 accounts).

- **Plan-Justified Tuning (`20261220124000_workspace_scale_indexes_and_counts.sql`):**
  - `EXPLAIN (ANALYZE, BUFFERS)` across 25 seeded accounts showed `calendar_events` range queries already used `calendar_events_owner_end_idx` (`0.283 ms`, `6` buffer hits — no change needed), whereas `readNotificationCounts` fired **4 parallel PostgREST HTTP requests** scanning dismissed rows via the unique reminder index and `documents` search lacked an `(owner_id, created_at desc, id desc)` index.
  - Adding `notifications_owner_active_category_idx (owner_id, category, is_read) where not dismissed`, `documents_owner_created_idx (owner_id, created_at desc, id desc)`, and single-RPC `public.get_notification_counts()` reduced notification-count HTTP fan-out by **75%** (`4 -> 1` request), executed all four counts in `0.376 ms` (`7` buffer hits), and cut 2-account warm `notificationCounts` p95 from `139.46 ms` to **`18.40 ms`**.
- **First Observed Bottleneck & Tested Envelope:**
  - Unthrottled bursts exceeding ~250 simultaneous loopback sockets saturate local Kong/PostgREST (`TypeError: fetch failed`). Under realistic per-session concurrency (2 waves × 4 parallel calls per active user), all tiers up to **25 concurrent synthetic accounts (200 calls/pass)** passed with **`0` errors**, **`0` isolation violations**, and all operations well under the `1,000 ms` threshold. At 25 accounts, PostgREST/Kong connection queuing (`~172–189 ms` warm p95 across single-RPC ops vs. `0.4–1.7 ms` raw Postgres execution) is the first scaling ceiling. Hosted multi-hundred-user capacity remains **UNKNOWN** until measured on hosted infrastructure.

| Tier | Pass | Calls | Errors / Isolation | Max Queue Age (ms) | `deckSummary` p95 | `calendarRange` p95 | `notificationCounts` p95 | `documentSearch` p95 | `flashcardsDeepPage` (3-page cursor) p95 |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 accounts | Cold / Warm | 16 | 0 / 0 | 479 / 788 | 17.5 / 39.4 ms | 18.8 / 44.0 ms | 18.0 / 53.6 ms | 12.4 / 25.9 ms | 34.1 / 62.5 ms |
| 10 accounts | Cold / Warm | 80 | 0 / 0 | 1,610 / 1,996 | 95.9 / 75.8 ms | 135.6 / 97.9 ms | 97.6 / 98.5 ms | 94.7 / 91.9 ms | 178.3 / 160.6 ms |
| 25 accounts | Cold / Warm | 200 | 0 / 0 | 4,173 / 4,852 | 268.9 / 185.0 ms | 292.9 / 182.6 ms | 291.7 / 188.3 ms | 236.4 / 174.5 ms | 376.6 / 365.2 ms |

## Client Route Loading Baseline & Budgets (`K2`)

Measured across **3 cold + 3 warm repeat runs** against the production build (`next start` on `127.0.0.1:3100`, Chrome `1440x900`) via `node scripts/measure-route-loading.mjs`:

- **Measured Trace Reduction:** Cold baseline traces showed a single **`678.1 KB`** chunk (`@iconify-json/lucide`, all ~1,500+ icons) loaded on every workspace route (`37%` of cold JS). Replacing it with a test-enforced 76-icon subset (`src/components/common/lucideIconSubset.ts`, `20.4 KB`, verified `< 64 KB` and 100% coverage in `scripts/test-workspace-layout.mjs`) cut **~660 KB (`-36%` to `-38%`)** off every cold workspace route with zero visual regressions (`14/14` student Chrome E2E passed, `signOutIsolationPassed: true`).
- **Route Budgets (local production build):** Cold decoded JS `<= 1,350 KB` on workspace routes (`<= 1,050 KB` on `/login`), warm client-navigation CLS `<= 0.05` (measured `0.0000`), and warm Supabase request count strictly lower than cold.

| Route | Cold JS Before -> After (median) | Cold Render (median) | Warm Render (median) | Cold / Warm Supabase Req | Max Cold / Warm CLS |
| --- | --- | ---: | ---: | --- | --- |
| `/login` | 965.4 -> 965.3 KB | 1,348 ms | — | 0 / — | 0.0004 / — |
| `/dashboard` | 1,834.2 -> **1,174.0 KB** (-36.0%) | 1,279 ms | 602 ms | 5 / 4 | 0 / 0 |
| `/calendar` | 1,812.3 -> **1,152.0 KB** (-36.4%) | 1,227 ms | 579 ms | 3 / 1 | 0.0221 / 0 |
| `/documents` | 1,766.4 -> **1,106.1 KB** (-37.4%) | 1,274 ms | 541 ms | 6 / 4 | 0 / 0 |
| `/ai-assistant` | 1,746.3 -> **1,086.0 KB** (-37.8%) | 1,186 ms | 340 ms | 2 / 0 | 0.0014 / 0 |

## Recalculated Core Engineering Scorecard (`L3` — 21 December 2026)

- **Scope & Metadata:** Base Git commit `13e8a35b056867fc84a6de036964686b28040622` + Core Engineering Batches 1–8 (`A1–A3`, `T1–T2`, `B1–B3`, `C1–C3`, `D1–D3`, `E1–E2`, `F1–F3`, `G1–G3`, `J1–J3 core`, `K1–K2`, `L1–L3`). **Admin dashboard workstream (`H1–H3`, `I1–I3`) remains paused (`4/10` readiness unchanged)** and is excluded from the Core column using the identical 20 criteria and weights from `tasks/engineering-improvements/plan.md`.
- **Environment:** Windows 11, Node `v24.18.1`, Python `3.13.7`, Docker `29.8.1`, Supabase CLI `2.119.0`, PostgreSQL `17.11`.
- **Verified Check Outcomes:** `tsc --noEmit` PASS; `npm run build` PASS (`29/29`); `npm run test:offline` (`50` suites) **`283/283` PASS**; `check-database-types.mjs` PASS (`0` drift); disposable `B2` clean-install & legacy-upgrade rehearsal PASS (**`0` catalog diffs**, **`39/39` pgTAP / `1,104/1,104` assertions** + `25/25` `notifications.test.sql` after `D3`); `test-ai-recovery-local.mjs` **`2/2` PASS** (`~874 ms`); `L2` hashed Docker rebuilds + tamper test + `--network none` worker tests (`46/46` PDF, `6/6` science, `11/11` course-text, `2/2` fixture) PASS; `D3` `2/10/25`-account benchmark PASS (`0` errors); `K2` route trace PASS (`-660 KB` cold JS, `0` warm CLS, sign-out isolated); Student Chrome E2E (`test-ui-entry.cjs`, `test-curriculum.cjs`, `test-clean-workspace.cjs`) **`14/14` PASS**.
- **Unresolved Risks & Unknowns (Remain `UNKNOWN` / `NO_GO`):** Hosted cloud load/latency, real-user RUM/CWV, hosted Supabase PITR/RTO timing, blind protected PBQ academic holdout, live OpenRouter/provider ZDR legal sign-off, production AI budget approval (`goNoGo: NO_GO`), persistent dev DB's 6 historical unrecorded `schema_migrations` entries (requires explicit operator approval + backup before repair), and paused Admin dashboard operational wiring (`H1–I3`).
- **Rollback Ownership:** Release owner must assign a named deployment owner before launch. UI/query regressions revert as isolated commits; schema regressions preserve data, disable affected writes, and apply reviewed forward fixes (never destructive down-migrations); AI/worker regressions engage `global_ai_disabled = true` / `external_inference_disabled = true`, revert worker images to the prior verified digest, and reconcile any `uncertain_quarantined` attempts before reopening.

| Criterion | Weight | Baseline Core (19 Dec) | Recalculated Core (21 Dec) | Evidence Summary |
| --- | ---: | ---: | ---: | --- |
| Functional correctness | 8% | 7 | 9 | C1–C3, D1–D2, E1 (14/14 Chrome E2E), B2 clean/upgrade parity |
| API contracts | 6% | 8 | 9 | Typed RPCs + CI `check-database-types.mjs` (0 drift) |
| Data integrity & concurrency | 7% | 6 | 9 | Revision-locked session notes, multi-source attachments, 1,107+ pgTAP |
| Identity & access control | 9% | 9 | 9 | Preserved FORCE RLS, live-actor guards, 45/45 export isolation |
| Application security | 6% | 8 | 9 | Zero-PII observability, `--require-hashes` worker locks + tamper check |
| Privacy & retention | 5% | 6 | 9 | J1 export spec + 45/45 pgTAP; J2 deletion/restore/crash drill + 48/48 pgTAP |
| Architecture & modularity | 5% | 8 | 9 | G1–G3 decomposed action validators, transport seam, pure router evaluators |
| Complexity management | 5% | 5 | 8 | Top 3 core hotspots cut: 137->17, 106->14, 92->19 branches |
| Maintainability & reuse | 3% | 6 | 8 | Shared `local-test-target.mjs`, `attachedFiles.ts`, `folderPaths.ts`, `test:offline` |
| Type safety | 4% | 8 | 9 | Strict `tsc --noEmit` + automated DB catalog type check |
| Scalability | 6% | 6 | 8 | D1 >100 search, D2 >1,000 folder tree, D3 2/10/25 envelope (hosted Unknown) |
| Runtime performance | 4% | 6 | 8 | D3 7.6x notification p95 speedup; K2 -36–38% cold JS, 0 warm CLS (hosted Unknown) |
| Reliability & recovery | 5% | 8 | 9 | J2 pre/post-commit crash & lease fence; B2 `pg_restore --exit-on-error` (hosted RTO Unknown) |
| AI quality, cost & safeguards | 5% | 7 | 8 | F1–F3 multi-mode offline E5, 6/8 hybrid paraphrases, kill-switch proof (`NO_GO` retained) |
| Test effectiveness | 6% | 8 | 9 | 283/283 offline, 1,107+ pgTAP, 14/14 student E2E, isolated multi-stack targets |
| CI & reproducibility | 4% | 6 | 9 | A3 LF pinning, E2 5 parallel CI jobs, B3 types gate, L1–L2 locks |
| Dependency & build integrity | 3% | 8 | 9 | Hashed Linux `x86_64` worker lockfiles + pinned digests + clean `next build` |
| Observability | 3% | 6 | 8 | J3 core structured zero-PII events, `X-Request-Id`, worker metrics (Admin loader deferred) |
| Accessibility & usability | 3% | 7 | 8 | K1 hardened `Dialog.tsx` focus trap/IME/Escape restore (screen-reader audit pending) |
| Documentation & operations | 3% | 6 | 8 | L3 refreshed docs, tested envelope, rollback rules, honest Unknowns |
| **Weighted Core Score** | **100%** | **7.08** | **8.68** | **+1.60 Core gain; Admin readiness remains separate at 4/10 (paused)** |





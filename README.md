# GetStudy

Signed-in Next.js app and Supabase backend. See the [architecture and delivery order](docs/ARCHITECTURE.md).

## Run locally

Start Docker Desktop. From this folder, run the following PowerShell commands with Node.js and npm available. The pinned Supabase CLI runs through npm, and Docker downloads any images missing from its cache.

```powershell
npm.cmd exec --yes --package=supabase@2.119.0 -- supabase start -x realtime,imgproxy,postgres-meta,studio,edge-runtime,logflare,vector,supavisor
npm.cmd exec --yes --package=supabase@2.119.0 -- supabase migration up --local
npm.cmd exec --yes --package=supabase@2.119.0 -- supabase test db
```

The local API is at `http://127.0.0.1:55421` and Postgres uses port `55422`. The local stack includes Auth, the Data API, and Storage.

Use `supabase status` through the same pinned CLI to find the local values for `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Keep local secrets out of version control. Pass [the generated Database type](supabase/database.types.ts) to the browser and server Supabase clients.

Copy `.env.example` to `.env.local` and fill in the local publishable key. From this directory, start the signed-in app:

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run dev
```

Open `http://127.0.0.1:3000`. If another service uses port 3000, run `npm.cmd run dev -- --port 3100` and use `http://127.0.0.1:3100` throughout sign-up and recovery. Both callback origins are allow-listed locally. Open the test confirmation email in [Mailpit](http://127.0.0.1:55424). Tasks can stand alone. Create a subject before adding a calendar event. The Alula landing page (`/`), Supabase Auth sign-in/signup/recovery (`/login`), private onboarding upload (`/onboarding`), and `/splash` flow are integrated with the real backend. Run `npm.cmd run typecheck` and `npm.cmd run build` to verify the app.

The signed-in workspace uses the layout, theme and components from `GetStudy-Web-Clean`. Dashboard, Calendar, Tasks, Subjects, Documents, Flashcards, Notifications and Settings use Supabase services. The signed-in [AI Assistant](/ai-assistant) searches documents and chapters for cited excerpts. Generated answers and voice are disabled. Conversation history is in memory until reload or sign-out. Google Drive sync and timetable imports remain unavailable.

Flashcards, deck tags, study notes, and spaced-repetition review state are persisted in PostgreSQL (`public.flashcards` + `public.record_flashcard_reviews`, forced owner RLS) so progress syncs across devices for the signed-in account. Legacy browser-only reminder settings remain isolated per origin. Use the same URL and port when returning to a session.

## Subjects and tasks contract

All operations below use the signed-in student's session.

| Operation | Supabase call |
| --- | --- |
| Read or create a subject | Read `subjects`, or insert `name` and a six-digit hex `color`. |
| List tasks | Call `list_tasks`. Filters are `p_subject_id`, `p_completed`, `p_due_from`, and `p_due_through`. Pass `p_limit` between 1 and 100 and use the response's `nextCursor.dueDate` and `nextCursor.id` as `p_after_due_date` and `p_after_id`. Dates use `YYYY-MM-DD`. |
| Read one task | Read `tasks` by ID and include the related `subtasks` ordered by `position`. |
| Save a task and its subtasks | Call `save_task` with `p_subject_id`, `p_title`, `p_due_date`, `p_priority`, and optional `p_description`. Pass `null` for `p_subject_id` to save a task without a subject. Omit `p_task_id` to create. To edit, pass the task ID and the full desired `p_subtasks` array. Include an existing subtask's `id` to preserve it. The order of the array is the display order. An inaccessible or missing task returns `null`. |
| Mark a task or subtask complete | Set `completed` on the selected row. |
| Delete a task | Delete the task by ID. Its subtasks cascade. |
| Read dashboard data | Call `get_task_dashboard` for `workspaceDate`, `todayTasks`, `pendingCount`, and `completedCount`. |
| Set the workspace time zone | Insert the student's `profiles` row if it is missing, or update its `time_zone`. Use an IANA time zone such as `Africa/Tunis`. The default is UTC. |

`list_tasks` returns `items`, `nextCursor`, `workspaceDate`, and whole-workspace counts. `save_task` returns the saved row and its ordered `subtasks`. Record fields use database column names such as `due_date` and `subject_id`. The task list and dashboard response keys listed above use camel case.

Use a single `save_task` call for edits that span a task and its subtasks. Its writes commit together. Requests sent separately through the Data API each have their own transaction.

To stop the GetStudy stack, run `npm.cmd exec --yes --package=supabase@2.119.0 -- supabase stop` from this folder.

## Calendar and exams contract

| Operation | Supabase call |
| --- | --- |
| Read the calendar | Call `list_calendar_events` with `p_from` and `p_through` as inclusive `YYYY-MM-DD` workspace dates. Request up to 62 days to cover the visible grid. Results include events that overlap the range. For dense calendars, order the RPC response by `starts_at` and `id` and page it with `.range()` to stay within the Data API row limit. |
| Create or edit an event | Insert or update a row in `calendar_events`. The required fields are `subject_id`, `title`, `kind` (`university`, `revision`, or `exam`), `starts_at`, `ends_at`, and `time_zone`. Use timestamps with explicit offsets and keep the scheduling time zone, such as `Africa/Tunis`, in `time_zone`. |
| Record attendance or remove an event | Update `attended` or delete the row by its event ID. |
| Read the dashboard's classes and exams | Call `get_calendar_dashboard` for `workspaceDate`, `todayClasses`, and up to ten `upcomingExams` whose start time has yet to pass. |

For an exam, pass optional `coefficient`, `allowed_material`, and `format_guidelines`. Use the subject ID to look up its name and color. Time-range reads use the student's workspace time zone. Event details retain the original scheduling zone. Recurrence and timetable imports need a separate contract.

## Curriculum contract

| Operation | Supabase call |
| --- | --- |
| Create a subject | Insert `name` and `color` into `subjects`, with optional `code`, `professor`, and `coefficient`. |
| Read the curriculum overview | Call `get_curriculum_subjects` with up to 500 IDs in `p_subject_ids`. It returns chapter and mastery counts, the highest chapter number, and the number of chapters matching `p_search`, `p_level`, and `p_difficulty`. The search is a case-insensitive literal substring of the subject name, chapter title, or description. |
| List or save chapters | Call `list_curriculum_chapters` with `p_subject_id`, the overview filters, and the page offset and limit. Results are ordered by chapter number and ID. To create, insert `subject_id`, `number`, and `title` into `chapters`. Chapter numbers are unique per subject. |
| Record mastery | Update a chapter's `level` to `not_started`, `beginner`, `intermediate`, or `mastered`. Difficulty accepts `easy`, `medium`, and `hard`. A study action can also send `last_studied_at` with an explicit offset. |
| Read subject progress | Call `get_subject_progress` for each subject's `subject_id`, `chapter_count`, `mastered_count`, and `progress`. Progress is the rounded average of chapter mastery scores (0, 35, 70, 100), or 0 for a subject with no chapters. |
| Manage exam coverage | Read `exam_chapters` filtered by `exam_id`. Link an exam by inserting `exam_id`, `chapter_id`, and the shared `subject_id`. Delete the link to remove coverage. Deleting a chapter or exam clears its links. Unlink coverage before changing the event's kind or subject. |

For the chapter form, suggest one more than the highest existing chapter number, or 1 for a new subject. Map the UI's difficulty labels to lowercase before saving.

The workspace reads subject metadata in alphabetical batches of 500 for its subject pickers. The Subjects screen displays 25 subjects per page and fetches chapter details in pages of 25 when a subject opens.

Run `node --experimental-strip-types --test scripts/test-workspace-layout.mjs` for calendar layout and review scheduling. Run `node --test scripts/test-curriculum.cjs scripts/test-clean-workspace.cjs` against a local production build to exercise the signed-in workspace and a 1,002-subject account. These tests use the Supabase CLI on PATH (or the executable named by `SUPABASE_CLI`), a resolvable `playwright/test` package, and installed Chrome. Set `GETSTUDY_TEST_PORT` if the preview uses a port other than 3100. The tests create and remove their own local accounts.

## Documents contract

All calls use the signed-in student's session.

| Operation | Supabase call |
| --- | --- |
| Browse folders | Read `document_folders` by `parent_id`, using a null parent for the root. Sort by name and ID, page the results, and filter on name for a folder search. Insert `name` and an optional `parent_id` to create a folder. Delete empty folders. |
| Browse or search files | Read `library_documents` by `folder_id` (null for the root). Sort by newest then ID, page the results, and search titles, file names, and subject names in the selected folder. Use `size_bytes` and `mime_type` from Storage. |
| List unfinished uploads | Read `pending_documents` by `folder_id`, paged by newest then ID. It lists only the signed-in student's registrations whose files have yet to appear in Storage. |
| Register an upload | Insert `title`, `file_name`, and `category` into `documents`. Pass `folder_id` and `subject_id` when selected. Use the returned `id` and `storage_path`. |
| Upload a file | Call `storage.from('study-documents').upload(storage_path, file, options)` with the real browser `File` and its content type. Use the same record and path for a retry. If the response was lost, check `library_documents` by ID before retrying. |
| Download a file | Call `storage.from('study-documents').download(storage_path)` and save the result using `file_name`. |
| Delete a document | Remove `storage_path` through the Storage API, then delete the `documents` row by ID. Retry the same sequence after an interrupted deletion. A pending registration without bytes can be discarded directly. |
| Link a document to a chapter | Insert `chapter_id` and `document_id` into `chapter_documents`. A document can be linked to several chapters in the same account. Delete the link by both IDs to unlink it. |
| Find source files for a chapter | Read `chapter_library_documents` filtered by `chapter_id`. It returns uploaded files the signed-in student owns. |

Use categories `course_notes`, `problem_set`, `past_exam`, and `summary`. The private bucket accepts PDF, DOC, DOCX, text, LaTeX, PNG, and JPEG with the supported media types and a 50 MiB limit. For LaTeX, set a supported TeX type or `text/plain` when the browser leaves it empty. The limit and MIME allowlist validate upload metadata. The UI should download files as attachments.

The library shows an entry once its file exists. The migration adds a trigger scoped to this bucket on Supabase's object catalog to ensure an upload cannot finalize after its registration is deleted. Keep a private upload and deletion smoke test when upgrading Storage. Account removal must clear documents through the same Storage and metadata sequence before deleting the Auth user.

### Document passage retrieval

In the local stack, completed PDF, PNG, and JPEG uploads queue a background indexing job. Link the document to a chapter to include it in that chapter's search. Install the pinned dependencies from `scripts/pdf-indexer-requirements.txt` in the worker's Python environment. For OCR outside Docker, make Tesseract available on PATH and set `GETSTUDY_OCR_LANGS` to installed languages, such as `eng+fra`. Read the local API URL and worker key from the pinned Supabase CLI and keep the key in the worker's environment, away from browser code and version control.

~~~powershell
$status = (npm.cmd exec --yes --package=supabase@2.119.0 -- supabase status -o json) -join "`n" | ConvertFrom-Json
$env:SUPABASE_URL = $status.API_URL
$env:SUPABASE_INDEXER_KEY = $status.SERVICE_ROLE_KEY
try {
    python -B scripts/index_pdf.py --worker
} finally {
    Remove-Item Env:SUPABASE_INDEXER_KEY
}
~~~

Add `--once` to process at most one queued upload, or pass an uploaded document ID as the sole argument to index a supported file uploaded before its queue trigger ran. The queue retains jobs when the worker is offline and archives files with permanent content errors or exhausted retries. The worker uses embedded text when a PDF page has enough text and tries OCR on scanned pages with little or no embedded text. OCR can misread handwriting, formulas, and low-quality scans. Standalone images are returned as source images with page number 1.

OCR has a 20-second limit per page and a 120-second limit for the full extraction. Long scans may exceed these limits and use the queue's retry budget.

Build the parser with `docker build --platform=linux/amd64 -f scripts/pdf-indexer.Dockerfile -t getstudy-pdf-indexer scripts`. It includes Tesseract with French, English, and Arabic language data. On the trusted worker host, set `SUPABASE_URL`, `SUPABASE_INDEXER_KEY`, and `GETSTUDY_PARSER_IMAGE` to the parser's locally built image ID. Start the supervisor with `python -B scripts/index_pdf.py --worker`. The supervisor downloads the authorized source and gives the parser only its bytes and MIME type. It starts the parser without network access, as a non-root user with a read-only filesystem and bounded memory, CPU, scratch space, process count, duration, and output. Only the trusted supervisor needs Docker engine access and Supabase credentials.

For a disposable local Supabase stack, use `http://127.0.0.1:55421` on the host. The local configuration also supports subprocess extraction for diagnostics when `GETSTUDY_PARSER_IMAGE` is unset. A remote Supabase origin requires the isolated parser. Run `python -B -m unittest discover -s scripts -p test_index_pdf.py -k PdfIndexerTests` for the native-PDF, parser response, and lease regressions without OCR.

Call `search_chapter_document_passages` as the signed-in student with `p_chapter_id` and `p_query`. Optionally pass `p_document_id` to limit the search to one linked file and `p_limit` to request up to 20 passages. Results include the source title, ID, one-based page number, MIME type, text, and extraction method. Label `ocr` text as machine-read in citations and let students open the original. A removed or replaced file stops returning its old text. Run the extraction tests with `python -B -m unittest discover -s scripts -p test_index_pdf.py`.

### Assistant retrieval API

Send a JSON `POST` to `/api/assistant/ask` with the signed-in student's same-origin session cookie. Include `question` and an optional `chapterId`, `documentId`, or `documentName`. A selected `documentId` takes precedence. An exact title or filename can resolve an owned upload outside the active chapter. The assistant also understands quoted references such as `Dans le document « Énergie et transformations »`. An open chapter supplies context when no document is specified. Questions accept up to 300 characters.

Title and filename matching treats equivalent Unicode accents and letter case as the same. In a question such as `Où se trouve l’exercice n° 12 ?`, retrieval looks for the exercise label and its exact number together.

An `evidence` result returns candidate citations with `documentId`, `title`, one-based `page`, `passageNumber`, `excerpt`, `mimeType`, and `extractionMethod`. The `choose_document` status returns up to six choices. Other results are `needs_scope`, `not_found`, and `no_evidence`. For a selected or named file with no current searchable passages, `indexing` means a job is queued, running, or awaiting retry. `index_failed` means that version's job reached a terminal failure. `not_indexed` means it has neither searchable passages nor a tracked job. Hybrid retrieval is optional. These candidates still need a separate sufficiency check before answer generation.

Requests have a shared limit of 30 per account per minute. A `429` includes `Retry-After`. Errors use `{ "error": { "code": "..." } }` and all responses disable caching. The local HTTP verification script is `node scripts/test-assistant-ask.mjs` with the local app listening on port 3135 and the local Supabase values set. The CI workflow runs this check against the production build on port 3100.

The optional answer pilot uses `generate: true` on the same request. Enable the pilot on the server with `GETSTUDY_ASSISTANT_GENERATION_ENABLED=1` and configure `GETSTUDY_ASSISTANT_MODEL_URL`, `GETSTUDY_ASSISTANT_MODEL_TOKEN`, and `GETSTUDY_ASSISTANT_MODEL` for the approved OpenAI-compatible runtime. A successful `answer` includes the answer text and verified citation locations. Each answer citation includes the current `storageObjectId` and `storageVersion`. Text citations include a verified excerpt. Visual citations have `kind: "visual"`, a document ID, a title, a page, and an optional one-based region ordinal. Abstentions return `insufficient_evidence`. Unavailable visual or model services fall back to authorized evidence.

For OpenRouter, set `GETSTUDY_ASSISTANT_PROVIDER=openrouter` and use a server-only `OPENROUTER_API_KEY`. Text starts with ERNIE 5.5 Flash Preview and can fall back to Nemotron 3 Ultra. Images use Nemotron 3.5 Super VL. Override the ordered pools with `GETSTUDY_OPENROUTER_TEXT_MODELS` and `GETSTUDY_OPENROUTER_VISION_MODELS`, each with up to two comma-separated `:free` model IDs that support that input. A second attempt requires sufficient time and a fresh source check. A quota response ends the model attempts for that Ask.

OpenRouter requests default to the no-collection and zero-data-retention routing filters. If no eligible inference endpoint can serve the request, Ask returns authorized evidence. `GETSTUDY_OPENROUTER_LOCAL_STANDARD_ROUTING=1` is available for synthetic or approved samples on a loopback Supabase stack. The shared provider budget and provider policy review are required before enabling for a hosted cohort.

For the local visual pilot, run `python -B scripts/serve_document_crops.py` with the local `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, the pinned `GETSTUDY_PARSER_IMAGE`, and a random 32-byte hex `GETSTUDY_CROP_SECRET`. Give Ask the same secret and set `GETSTUDY_CROP_URL=http://127.0.0.1:8743`. The crop server needs access to the local Docker engine. A remote caller requires a private HTTPS proxy and a separate pilot rollout. Omit the generation enable flag to keep the retrieval-only contract.

### Semantic passage search

Install `scripts/pdf-indexer-requirements.txt` (`--only-binary=:all: --no-deps --require-hashes`) and then `scripts/pdf-semantic-requirements.txt` in a CPU Python environment, and cache `intfloat/multilingual-e5-small` at the revision recorded in `scripts/index_pdf.py`. Set `GETSTUDY_PDF_SEMANTIC=1` for the indexing worker to publish text and 384-dimensional embeddings together. Use the same mode for all workers consuming this queue if semantic search is enabled. Reindex PDFs indexed before enabling this mode to add their embeddings. The worker loads the cached model offline.

Run `python -B scripts/serve_embeddings.py` in that environment to keep the query model warm on loopback port 8090. Set the same random `GETSTUDY_EMBEDDINGS_TOKEN` of at least 24 ASCII characters in this process and the Next.js server. Set the server-only `GETSTUDY_EMBEDDINGS_URL` to the service origin, such as `http://127.0.0.1:8090` locally. Use a private TLS endpoint for a remote service. The encoder process needs only the model cache and its service token.

Ask uses the signed-in student's session for the hybrid database query. It falls back to keywords after 500 ms or when the encoder is unavailable. Exact exercise labels use keyword retrieval. Run the Ask HTTP test with `GETSTUDY_TEST_HYBRID=1` against an app configured with the encoder to exercise the hybrid branch.

The worker Dockerfile has an optional `semantic` build target. Build it with `docker build --target semantic -f scripts/pdf-indexer.Dockerfile -t getstudy-semantic scripts`. Mount a prepopulated Hugging Face cache read-only at `/models`. Use the default command for semantic indexing against a disposable local stack. For hosted indexing, run the supervisor with the semantic runtime on the trusted host and use the smaller isolated parser image for extraction. For query serving, use entrypoint `python` and arguments `-B /app/serve_embeddings.py --host 0.0.0.0`, with only the encoder token set. Bind the service to loopback or place it behind a private TLS gateway.

Generate a query embedding on the trusted backend with the same model and the `query: ` prefix. For local checks, pipe UTF-8 query text to `python -B scripts/index_pdf.py --embed-query`. Pass the embedding as a JSON array string in `p_embedding` to `search_chapter_document_passages`. It combines keyword and exact vector results scoped to the chapter. The Docker worker command above runs in keyword mode by default.

### Local answer-generation pilot

With an authenticated llama.cpp server on loopback, set `GETSTUDY_GENERATION_URL` to its origin and `GETSTUDY_GENERATION_TOKEN` to its API key. Run `node scripts/evaluate_assistant_generation.mjs path/to/fixture.json`. The fixture has a `cases` array with an `id`, `question`, and ranked `passages` for each case. Each passage carries its one-based `page` and `excerpt`.

The pilot sends up to six excerpts and returns an answer with validated citations, an explicit abstention, or a passages-only fallback. The pilot checks each quote against the text sent to the model and recovers its page from the supplied passage. The runner prints the case ID, outcome, duration, and cited quotes for local review. Check whether each quote actually supports the answer, especially when the PDF layout carries meaning. The Ask API continues to return retrieval results while the model is being evaluated.

Run the transport and citation checks with `node --test scripts/test_assistant_generation.mjs`.

## Notifications contract

| Operation | Supabase call |
| --- | --- |
| Generate eligible alerts | Call `refresh_notifications` on inbox or dashboard refresh. The function uses the signed-in student, server clock, and saved preferences. It returns the count of new alerts. Repeating the call does not generate another alert for the same source, scheduled time, and reminder type. |
| Read or filter the inbox | Read `notifications` with `dismissed = false`, ordered by `created_at` and `id` descending. Paginate and optionally filter by `category` or `is_read`, or search `title` and `message`. Use `source_id` and `category` to resolve the task or calendar event. Alerts remain in the inbox if the source changes or is deleted, until the student dismisses them. A rescheduled source can generate a new alert. |
| Read the unread count | Request an exact count of `notifications` with `dismissed = false` and `is_read = false`. This count is independent of the list's search, category, and page. |
| Toggle read, mark all, or dismiss | Update `is_read` or `dismissed`. To mark all visible inbox alerts as read, set `is_read = true` with filters for unread and undismissed rows. |
| Read or save preferences | Read `notification_preferences`. Create the row on first save or update the saved row. Use `exam_48h`, `exam_morning`, `class_15m`, `assignment_24h`, `assignment_2h`, `ai_digest`, `drive_sync`, and `sound_effects`. Defaults match the UI, with only `drive_sync` off. |

Exam alerts become eligible within 48 hours or from 07:00 on the exam date in the student's workspace time zone. Class alerts use a 15-minute window. Assignment deadlines are the start of the day after the task's due date in the workspace time zone, with 24-hour and two-hour reminders. Only upcoming events and incomplete, unexpired assignments are eligible. If more than one threshold is open on a refresh, each enabled reminder can appear. Reminders generate only while the app refreshes. Background delivery, email, and push are outside this slice. AI digest and Drive sync preferences can be saved for their future integrations.

## API authentication

Supabase exposes table operations under `/rest/v1/<table>` and database functions under `/rest/v1/rpc/<function>`. The Supabase client sends the project publishable key and the signed-in user's access token. For a direct HTTP request, send the publishable key in the `apikey` header and the access token in the `Authorization: Bearer <access_token>` header. PostgreSQL grants and row-level policies enforce access on the server. The publishable key alone cannot access student records.

### Next.js sign-in and recovery

Use the same Next.js origin throughout the local auth flow so the browser can send its PKCE verifier cookie back to the callback.

| Flow | Next.js integration |
| --- | --- |
| Sign up | Use `signUp` with an email, a password of at least 12 characters, and `emailRedirectTo` pointing to `/auth/callback` on the app origin. Show the email confirmation state. |
| Confirm email | Implement `/auth/callback` as a route handler. Exchange the returned `code` with `exchangeCodeForSession` using the cookie-aware server client. Redirect to the workspace after a successful exchange. |
| Sign in | Use `signInWithPassword`. Create a session only after the account email is confirmed. |
| Recover password | Call `resetPasswordForEmail` with the absolute `/auth/recovery` URL. Exchange the one-time code in that route and redirect to the password form. Save with `updateUser({ password })`. Keep the submit response generic for unknown email addresses. |
| Protect a request | Use the Supabase SSR server client and `getClaims()` in protected server entry points. Refresh and write the session cookies in the framework's request layer. For operations that need a fresh account check, use `getUser()`. Send data requests under the student's session. |
| Sign out | Use `signOut({ scope: 'local' })` for the current session. Use global sign-out only for a deliberate sign-out-all action. |

Keep callback destinations fixed on the app origin and avoid shared caching of authenticated responses. Confirmation and recovery links must be opened in the browser that started the flow. Local emails are visible at `http://127.0.0.1:55424`.

With the local stack running, use PowerShell 7 to run `./scripts/test-auth.ps1`. It tests confirmation, recovery, sign-out, denied anonymous or tampered-token requests, and isolation between two verified accounts against Auth and the Data API. It then removes its disposable database accounts. For hosted setup, apply the same Auth settings, configure HTTPS redirects and SMTP, and retest access with two accounts before launch.

## CI and releases

GitHub Actions runs five independent jobs in `.github/workflows/ci.yml` for pull requests into `main` and pushes to `main`: **Offline checks & typecheck**, **Database, pgTAP, types & SQL recovery**, **Isolated PDF & scientific workers**, **Student build, security & Chrome E2E**, and the separate **Admin Chrome E2E** job (paused while Admin UI work continues). Each job installs the lockfile and runs on Node.js 26 / Ubuntu 24.04 with its own isolated local Supabase or Docker environment.

Vercel builds branch previews and deploys `main` to Production. Review both the four core GitHub CI jobs and the Vercel Preview before merging. Require the four core CI jobs on `main` when the repository plan supports required checks.

For a production release, verify the target Supabase project, review pending migrations and apply approved schema changes before any app build that needs them. Configure `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in Vercel's Production environment. Verify the production domain, Supabase Auth redirect URLs and SMTP, and any production Sentry or PostHog settings.

After deployment, check the sign-in page, the signed-out workspace redirect, and a sign-in with a designated test account. Check Sentry for new errors. If the release needs rollback, use the previous Ready production deployment in Vercel and check that its app version works with the current Supabase schema. Treat database recovery as a separate operation.

## AI Control Plane, Engineering Verification & Status (21 December 2026)

- **Search vs. optional generation:** By default, the signed-in AI Assistant runs **retrieval-only scoped search** returning verified citations from the student's own uploaded documents and chapters. External answer generation remains **disabled by default** (`external_inference_disabled = true`, `0` approved endpoints, `$0` active budget cap, production status **`NO_GO`**) until manual PBQ holdout, ZDR legal sign-off, and owner MFA/four-eyes release gates are cleared.
- **Reproducible local verification commands (`$0` spend):**
  - `npm.cmd run typecheck` — strict TypeScript check
  - `npm.cmd run test:offline` — single entry point running all **50** offline Node suites (`283` tests; synchronized with `.github/workflows/ci.yml` and enforced by `checkCiTestRegistry`)
  - `node scripts/check-database-types.mjs` — read-only AST vs. PostgreSQL catalog check for `supabase/database.types.ts`
  - `node scripts/check-schema-drift.mjs` — read-only disk migration SHA-256 vs. `supabase_migrations.schema_migrations` drift check
  - `node scripts/rehearse-migration-upgrade.mjs` — isolated disposable clean-install vs. legacy upgrade + `pg_dump`/`pg_restore --exit-on-error` + full pgTAP rehearsal (never modifies persistent dev DB)
  - `node --test scripts/test-workspace-benchmark.mjs` (or `GETSTUDY_BENCH_TIERS=2,10,25`) — concurrent multi-account SQL benchmark & queue-age probe
  - `node scripts/measure-route-loading.mjs` — 3-repeat cold/warm route JS bytes, request counts, render timing, CLS, and sign-out isolation trace
  - `docker build --platform=linux/amd64 -f scripts/pdf-indexer.Dockerfile -t getstudy-pdf-indexer scripts` and `docker build --platform=linux/amd64 -f scripts/scientific-sandbox.Dockerfile -t getstudy-sci-sandbox scripts` — hashed (`--require-hashes --no-deps --only-binary=:all:`) non-root worker images
  - `node scripts/getstudy-ai.mjs doctor | rag-eval | eval-digest | l4-readiness | recovery-drill` — local containment, retrieval, governance, and two-connection recovery drills
- **Admin dashboard status (separate workstream):** The internal `/admin` dashboard remains **paused / work-in-progress** (`H1–H3`, `I1–I3` deferred while UI work continues; separate from Core Student App & Shared Backend readiness).
- See [ARCHITECTURE.md](docs/ARCHITECTURE.md), [AI-PROGRESS.md](docs/AI-PROGRESS.md), and [AI-V83-DEPLOYMENT-TOPOLOGY.md](docs/AI-V83-DEPLOYMENT-TOPOLOGY.md) for the tested local capacity envelope (`2 / 10 / 25` accounts), client route budgets, recalculated 20-criterion core scorecard, rollback rules, and remaining hosted release gates.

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

Open `http://127.0.0.1:3000`. If another service uses port 3000, run `npm.cmd run dev -- --port 3100` and use `http://127.0.0.1:3100` throughout sign-up and recovery. Both callback origins are allow-listed locally. Open the test confirmation email in [Mailpit](http://127.0.0.1:55424), then create a subject before adding a task or calendar event. The temporary sign-in screen uses real Supabase Auth. Run `npm.cmd run typecheck` and `npm.cmd run build` to verify the app.

Dashboard, Calendar, Tasks, Subjects, Documents, and Settings use the signed-in layout, views, and theme copied from the local `web/src` prototype. The Next.js app supplies live Supabase data and actions to those views. Prototype controls for later integrations remain visible where they are part of the layout. The temporary sign-in screen uses Supabase Auth.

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

Run `node --test scripts/test-curriculum.cjs` against the local preview to exercise a 1,002-subject account in Chrome. The test uses the Supabase CLI on PATH (or the executable named by `SUPABASE_CLI`), a resolvable `playwright/test` package, and installed Chrome. Set `GETSTUDY_TEST_PORT` if the preview uses a port other than 3100. It creates and removes its own local accounts.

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

Use categories `course_notes`, `problem_set`, `past_exam`, and `summary`. The private bucket accepts PDF, DOC, DOCX, text, LaTeX, PNG, and JPEG with the supported media types and a 50 MiB limit. For LaTeX, set a supported TeX type or `text/plain` when the browser leaves it empty. The limit and MIME allowlist validate upload metadata. The UI should download files as attachments.

The library shows an entry once its file exists. The migration adds a trigger scoped to this bucket on Supabase's object catalog to ensure an upload cannot finalize after its registration is deleted. Keep a private upload and deletion smoke test when upgrading Storage. Account removal must clear documents through the same Storage and metadata sequence before deleting the Auth user.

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

GitHub Actions runs **Verify app and database** for pull requests into `main` and pushes to `main`. It installs the lockfile, checks TypeScript, audits dependencies, applies migrations to a disposable local Supabase stack, runs database and Auth tests, and smoke-tests the Next.js production build. The runner uses Node.js 26 to match Vercel and uses its own local Supabase configuration.

Vercel builds branch previews and deploys `main` to Production. Review both the GitHub CI result and the Vercel Preview before merging. Require **Verify app and database** on `main` when the repository plan supports required checks.

For a production release, verify the target Supabase project, review pending migrations and apply approved schema changes before any app build that needs them. Configure `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in Vercel's Production environment. Verify the production domain, Supabase Auth redirect URLs and SMTP, and any production Sentry or PostHog settings.

After deployment, check the sign-in page, the signed-out workspace redirect, and a sign-in with a designated test account. Check Sentry for new errors. If the release needs rollback, use the previous Ready production deployment in Vercel and check that its app version works with the current Supabase schema. Treat database recovery as a separate operation.

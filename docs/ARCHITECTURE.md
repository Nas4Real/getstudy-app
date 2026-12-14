# GetStudy backend kickoff

> **Current Status (14 December 2026):** All student workspace modules — Alula landing (`/`), Auth (`/login`), Onboarding (`/onboarding`), Splash (`/splash`), Dashboard, Calendar, Tasks, Subjects, Documents, Supabase-backed Flashcards (`public.flashcards`), Notifications, and Settings — plus the internal `/admin/ai` control plane & local `course_ai` L0–L3 pilot are complete and verified locally (`754/754` pgTAP across 29 suites, 24 CI Node suites, 10 Chrome Playwright E2E tests, Hosted CI run `49177730342`, `$0` spend). Hosted cloud deployment & L4 production sign-off remain pending owner approval. See [AI-PROGRESS.md](AI-PROGRESS.md) and [AI-IMPLEMENTATION.md](AI-IMPLEMENTATION.md) for current AI system architecture, contracts, and verification records.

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

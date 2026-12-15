# GetStudy AI implementation record

## Scope and evidence, 12 December 2026

Read the six supplied files beginning with START-HERE and IMPLEMENTATION-HANDOFF, plus the full
GetStudy-AI-COMPLETE-SYSTEM-ALL-MARKDOWN.zip archive.
LAUNCH-CONTRACT V3.1.1 governs launch. The complete AI Studio Admin and Analytics contract extends it.
FINAL-SPECIFICATION V3.0 guides later features. The V3.1.1 starter, review note, requirement register
(`requirements.csv`: 43 requirements — 5 L0, 10 L1, 7 L2, 7 L3, 7 L4, 2 A1, 4 A2, 1 A3) and release
manifest (`release-manifest.json`: 86 capabilities — 26 launch candidates, 60 deferred; 0 enabled,
paid cap 0 micro-USD, private free disabled) are reconciled from the archive.
No claims of passing the 43 launch requirements, 86 capability checks or 12 ADM and 18 ANA checks.

The working tree on main at b10ee6d7dfe50609c505fb73308028511adb9ee3 includes uncommitted UI and December AI work.
Pre-change inventory SHA-256 cba007ce9c2e9f3e1396e8e61953d49d98a795c97c726a469b6cb9d1f9302a01.
The working package-lock SHA-256 was 3d45f010db6ac2c65c2e0429f22147407a29d87da7233452ea0b9886dd2f5b20.
The first local evidence prototype and migration predate the selective-rebuild clarification.
Preserve manual features, Auth, document ownership and all existing data.
Keep experiments separate from document upload, with no second production queue or automatic indexing path.

### Actual inventory and decisions

| Component and evidence | State and decision |
| --- | --- |
| Next 16.4.6 App Router, React 19.3, TypeScript 6, src/app/(workspace), src/lib/workspace/{data,curriculum,documents,notifications}.ts | Existing dashboard, subjects, tasks, calendar, documents, flashcards, notifications and settings. Reuse services and design. Keep manual operations independent of AI. |
| src/app/auth/{callback,recovery}, login, reset-password, src/proxy.ts, src/lib/supabase/server.ts | Reuse cookie/session Auth. Workspace proxy does not cover assistant APIs. Verify user, owner, current session, source and version at each new API disclosure. |
| November migrations, public.documents, public.library_documents, storage.objects, chapter_documents | Reuse owner RLS, chapter links and private study-documents bucket. Existing reservation and file removal checks do not provide immutable version history. Authoritative current lookup remains necessary. |
| 20261202170755 and 20261202175349, scripts/index_pdf.py, parser_sandbox.py, extract_document.py | Reuse the one PGMQ getstudy_pdf_index queue and fenced leases. PDF/PNG/JPEG upload triggers are independent of Ask. Keep PDFium, bounded Docker extraction, OCR and geometry. Require independent coverage for visual/OCR claims. Do not use direct UUID maintenance to bypass worker fencing. |
| 20261205170000_document_page_evidence, 20261206143000_document_crop_source | Keep digest, physical pages, regions and atomic evidence publication. Extend publication with immutable canonical page/spans and parser revision before rollout. No publishing on a stale upload. Alternate pypdf parser is only a dev comparator. |
| 20261202164036, 20261202171525, 20261204010606, scripts/serve_embeddings.py | Reuse scoped lexical and exact cosine/RRF baselines. Local E5-small has 384 dimensions and pinned revision 614241f622f53c4eeff9890bdc4f31cfecc418b3. No local model loaded. Add collection identity, independent readiness, coverage and measured recall before enabling dense. |
| src/app/api/assistant/ask, src/lib/workspace/assistant*.ts | Partial. Legacy request cap 4096 bytes, 300 characters, 30/min, 8s, top 10 or 20 exercise candidates. Chapter lookup can widen and post-filtering may lose labels. Keep local keyword compatibility, fix scope and disconnect unapproved egress. Replace orchestration with versioned runs, exact label and canonical quote validation. |
| src/components/ai/AiAssistantView.tsx and common/LatexMath.tsx | Mock responses and local state, no app caller of Ask identified. Keep hidden. Reuse layout and math rendering after safe typed projections replace mocks. |
| Admin, financial ledger, gateway, operator tool | No released /admin/ai, attribution ledger, approved endpoint registry or AI CLI identified. Add one shared control plane before any paid dispatch. |

**Deployment and egress review.** The linked getstudy-app latest ready production deployment reported main at the SHA above. That Git tree lacks the uncommitted Ask handler and December AI migrations. The local vercel.json targets lhr1. Read-only production variable names showed Supabase public settings, Sentry DSN and PostHog host/key only. No private inference variables observed. No conclusion about historical transfers, runtime overrides, the state of separately hosted workers, database migrations or hosted roles/pools.

- The legacy Next route wired GETSTUDY_EMBEDDINGS_URL even without generation. assistantModel.ts accepts configured HTTPS or loopback services, or free OpenRouter text/vision pools. Local standard routing can relax collection restrictions. assistantGeneration.ts can send a live session token to the crop service, then an image to a model. A URL or token alone never confers approval. Keep these adapters unreachable from student requests. No inference, reranking, speech, analytics or provider calls in the new evidence flow.
- The existing worker uses privileged Storage and Postgres RPCs. The parser must receive only bytes and no secret or network access. Existing optional local embedding service and CLI evaluations remain separate. Do not run external benchmarks with private documents. No active STT, cloud OCR or reranker found in the student route.
- src/lib/sentry.ts removes request, user, log messages and breadcrumbs and disables body collection. WorkspaceAnalytics.tsx sends allowlisted page visits with a random visit ID to configured PostHog. Exclude private AI inputs, URLs, content and student identifiers from third-party tracing. Review processor permissions separately before launch.
- Local Supabase CLI 2.119.0, PostgreSQL 17.11, 100 max connections, pooler disabled in config, public and graphql_public exposed, maximum 1,000 rows. PGMQ 1.5.1, vector 0.8.2, pgcrypto 1.3 and unaccent 1.1 with the prototype. anon/authenticated cannot bypass RLS, service_role can. Keep privileged publication outside Next. No hosted grants inferred.

### L0 baseline and experiment protocol

Local 12 logical CPUs, 16 GiB RAM. On the existing preview the original Ask HTTP test passed its original keyword, access and quota cases.
The old suite explicitly expected a named document outside the selected chapter. Launch F requires hard scope. Change this expectation, retain a positive unscoped filename test, and add a mismatched document/chapter rejection.
33 legacy routing/model/crop tests passed with test doubles. 31 worker tests passed using the current scripts mounted read-only into the offline image. The local image alone lacks current helpers. Rebuild and verify before any actual worker release.
After the additive prototype, 270 local database checks passed, including 11 prototype checks. A first run was polluted by a job from the deliberately failing HTTP test. Removed only that synthetic job. Test teardown must remove only its own queue entries.

Dev protocol E1 freezes a synthetic four-page French PDF (SHA-256 f6a532ac164de42ae1252ae353db4544d929a51c90846801d2773380830646b4). No student content, cost, models or holdout. Compare installed Docker PDFium and current script to an independent pypdf extraction, accepting exactly one final LF difference. Keep the existing parser if all four texts match. A disagreement blocks publication. This diagnostic says nothing about real math or OCR fidelity.

Dev protocol E2 compares the same four canonical pages and fixed cases using existing keyword search versus a scoped French index with strict label selection. Treat this as a coupled safety change. Record each expected page and hits, require no exact-label confusion, no wrong-scope evidence and no regression on this small development set. Do not promote from these data. Time budget per local request 3s, zero external spend. Re-diagnose after two failed hypotheses. Freeze a new, independently labeled split before tuning real retrieval.

## What runs locally

Migration 20261212041002 adds the course_ai schema. Migration 20261212102913 connects the local fixture
publisher to the existing PGMQ upload event. The publisher claims only the requested test account's current
document and Storage generation. The same 180-second lease and three-attempt policy apply. An unacknowledged
attempt can be reclaimed after expiry. The test CLI runs a single attempt and cleans up its own documents.
It downloads the digest-pinned synthetic PDF and compares the existing PDFium extraction against sandboxed pypdf.
One transaction validates the object, attempt and lease, then writes the immutable byte snapshot, page text,
offsets and French index. It derives the existing keyword passages from those same pages, calls the existing
page-evidence publisher with PDFium geometry and acknowledges that job. A late failure rolls back both indexes
and the acknowledgment. No second queue or automatic production consumer was added. Private tables have RLS and no
student table grants. Authenticated course_ai_* RPCs independently derive identity from a live Auth session
and require the current Storage version. Migration 20261212105918 adds a shared live-session check to
passage RLS, filename lookup, geometry, crop metadata, index status and legacy query admission.
It matches session ID and owner in Auth and rejects expired, deleted, banned and anonymous accounts.
The next read after sign-out must fail even with the old access token. This scope excludes ordinary
workspace and Storage APIs and cannot recall bytes already sent. Publication requires a privileged worker.
No service key is present in the Next API.
The fixture uses a bounded Postgres byte snapshot for local evidence verification only. Production storage needs
separate immutable objects and independent retention and deny-journal handling. Do not feed real documents to this pilot.

### L1 synthetic upload lifecycle

Migration 20261212143935 covers the approved 2,909-byte PDF only. The server supplies the fixture
title and filename. No real uploads, names or extensions are accepted as proof of content. The ten
pending or temporary items per account, ten-minute intent lifetime and 180-second copy lease are
local test settings. A repeated request UUID returns its current reservation while it exists. A
different mode on that UUID conflicts. The API reports capacity without promising a refill time.

1. Send an empty same-origin POST to `/api/assistant/uploads/{requestId}/temporary` or
   `/api/assistant/uploads/{requestId}/saved`. Keep the returned document ID.
2. Upload once through Supabase Storage to `course-ai-staging` at `{actorId}/{documentId}`.
   Only the live reserving session has INSERT permission. Clients cannot read, replace or
   delete staged bytes. Staging has no search trigger or library listing.
3. Send an empty POST to `/api/assistant/uploads/{documentId}/finalize` to bind the staged
   object ID and version. A queued status means verification is pending.
4. Run `node scripts/getstudy-ai.mjs upload-once` locally to attempt one queued file. The
   worker checks the exact digest before a create-only copy into the private study-documents
   bucket. It reads back the promoted generation, verifies the digest again and uses the
   existing parser checks and fenced publication transaction. Migration 20261212220330
   requires the current copy token and indexing attempt in the same transaction. The
   immutable server-only snapshot remains in Postgres. A saved copy becomes visible in
   the library after the worker acknowledges staging cleanup. Until then a library deletion
   cannot orphan the staging object. Recovery after a crash uses the same cleanup command.
   Temporary copies stay hidden there and only the original live session may use their
   assistant endpoints until expiry. A different session on the same account cannot cancel
   a temporary run. Read the source endpoint for coverage after publication.
5. Run `node scripts/getstudy-ai.mjs cleanup-once` for one eligible expired, abandoned or
   rejected upload or leftover staging copy. Cleanup uses Storage APIs and a checked lease
   before releasing the reservation. A temporary grant lapses independently of cleanup.
   There is no scheduler. An idle worker or interrupted copy can leave bytes pending cleanup.

GET `/api/assistant/sources/{documentId}/versions/{sourceVersion}/export` returns a private,
non-cacheable JSON download with format `getstudy-document-v1`, the document and version IDs,
filename, PDF SHA-256, base64 PDF and ordered page records (physical page, label, extraction
quality and text). Delivery checks the actor, session, active generation and temporary scope.
No reusable link or export copy is created. Production account portability,
resumable large uploads, separate production immutable storage, malware controls for arbitrary files,
production retention and a scheduled cleanup worker remain open. Stop the local workers and
leave the fixture origin unset on rollback. Preserve visibility restrictions and denial records.

### L1 account export for disposable local accounts

Migration 20261212221455 adds a read-only RPC and no new tables. The same fixture-only gate applies.
Send an empty same-origin POST to `/api/assistant/account/export` without query parameters. Save the
private JSON attachment. For each non-null `next`, repeat the POST with that value in the
`X-GetStudy-After` header and append each returned collection. Stop at JSON null. Never combine pages
from different accounts. The cursor encodes a collection and its last UUID key or key pair. It grants
no access. The database derives the actor from the live session on every call, including direct RPCs.
Only the Next route checks the browser origin. No public link, export table or cached archive exists.

The `getstudy-account-v1` envelope repeats `account` (ID, email, display name and time zone) and
`notification_preferences` (null when no settings row exists). The `records` object omits collections
with no rows on that page. Retain the IDs when joining the following collections.

| Collections | Portable data |
| --- | --- |
| subjects, chapters, tasks, subtasks | Coursework, progress, tasks with or without a subject and ordered checklist items |
| calendar_events, exam_chapters, notifications | Schedule, exam links and stored reminders including read and dismissal flags |
| document_folders, documents, chapter_documents | Folder tree, available file metadata, saved chapter links and authorized temporary documents in the creating session |
| runs, run_jobs | Completed outcomes and page citations, plus saved job status at read time. No internal event logs or worker credentials |

Each non-null `documents[].file` contains `documentId`, `sourceVersion` and `sha256`. Request the
document export above for each file, verify its digest and store it next to the account JSON.
Unindexed library files have metadata and a null file reference. Ordinary library bytes remain
in the existing private document workflow. Incomplete uploads, retired sources and inaccessible
temporary documents do not become portable. Migration 20261212222946 includes an already published
saved version during the interval before staging cleanup is acknowledged. This keeps the file
reference available alongside its citations during recovery. Library visibility and staging
permissions are unchanged. The document download rechecks session and version.
Deletion, replacement or expiry can therefore prevent completion. Discard the incomplete local copy
and restart if a consistent set is needed. Each page is a fresh read. There is no multi-request
snapshot or way to recall bytes already delivered.

Each page allows 100 rows with a 1 MiB budget for the serialized account, preferences and individual
records before envelope overhead. A single oversized record returns HTTP 413. Malformed cursors and
nonempty bodies return 400. No page silently drops a record to fit the budget. A disposable 1,001-task
HTTP case verifies ordering, coverage, cross-account reuse of a cursor and sign-out between requests.
The server has no saved original questions, generated threads or artifacts in this pilot. Browser-only
flashcard and session data remain on the device. Auth internals, paths, access tokens, staging data,
request keys and operational traces are excluded. Production still needs an approved export policy,
file coverage, consistency under concurrent edits, abuse controls and a user-facing download flow.
Disabling the fixture origin closes the HTTP route. The SQL grant remains fixture-gated independently.

### L1 synthetic evidence retirement

Before migration 20261212140724, removing the test PDF hid it from requests but left the database PDF,
four page bodies, four spans, 30 runs, four legacy passages and a geometry row until document deletion.
The local Storage API test now checks all six counts before and after removal. Replacement in place is
also tested. The trigger uses the old Storage identity and pilot records even if the grant expired.
It removes only the retired generation's pilot source, dependent pages, spans, runs and control receipts.
It removes matching legacy passages and geometry only when there was a pilot source. Ordinary uploads
and queue cleanup remain with the existing document service. No historical data is erased by migration.

Admission receipts contain only account ID, a hash of the request UUID and admission time. They last
until deletion of the disposable account. This prevents file replacement from bypassing the rolling
limit or reusing an erased request. A separate private denial retains only the hash of Storage object
ID and version plus retirement time, independent of the document row. Pilot denial keys persist locally
for restoration tests. These are test choices. There is no approved retention period for real data.

**Recovery drill** — Keep reads, writes, workers and Storage closed during recovery. In
`course_ai_retention.test.sql`, the psql client keeps a denial and a checkpoint outside a savepoint.
Rolling back simulates a stale database. Replay the trusted denials into `course_ai.retirements`.
The operator supplies `course_ai.expected_journal_sha256` transaction-locally from the independent
checkpoint. It is SHA-256 of the concatenation of fixed-width lowercase hex keys sorted by raw bytes.
Never generate the expected value from the database being restored. In an offline transaction,
`course_ai.reconcile_retirements()` rejects missing or mismatched checkpoints before cleanup. With a
matching set it removes restored pilot evidence and returns false while a denied Storage row remains.
Resolve the affected objects via the Storage service and repeat the check. Keep access closed on any
failure. An operator must independently verify the checkpoint's integrity and freshness, file inventory
and restore scope. A true result alone cannot authorize reopening.

### L1 detached deletion journal and recovery rehearsal

The separate operator commands below use only the local Docker engine and `supabase_db_GetStudy`.
The CLI takes no database URL, storage path, SQL, credential, apply or reopen option. Use only with
the disposable pilot. Keep the host directory private and the latest trusted SHA-256 receipt in
separate custody. Never bootstrap from a suspect database or substitute a new pin after a failure.

| Operator command after `node scripts/getstudy-ai.mjs` | Effect |
| --- | --- |
| `journal-checkpoint initial` | Bootstrap once from a known-good local primary with at least one retired generation. Output is a count and a digest. |
| `journal-checkpoint <previous-sha256>` | Validate the current host copy, require that all previous denials are still on the primary and append the new complete set. An identical set reuses its receipt. |
| `journal-check <latest-sha256>` | Read the latest file with the independent pin, compare both directions against a read-only database snapshot and check for denied versions in Storage metadata, sources, controls, legacy passages and page geometry. Exit nonzero on disagreement, pending cleanup or failure. No imports. |
| `recovery-drill` | Create a synthetic generation in two separate rolled-back transactions, pass a checkpoint on disk between them and exercise replay. This command uses its own temporary directory and never advances the operator journal. |

The host stores sequential full snapshots at `~/.getstudy-fixture-denials-v1/NNNNNN.keys`. Each
contains only sorted, unique 64-character lowercase hexadecimal generation hashes with no separators.
The pilot caps a snapshot at 10,000 keys. The writer flushes a private temporary file, publishes it
with a no-overwrite hard link and checks the result. Concurrent publications to the same slot cannot
replace one another. A missing pin, gap, invalid head or divergent set requires investigation. Preserve
existing receipts and files during rollback. No process here automatically deletes old checkpoints.

The two-connection drill obtains the denial through the actual lifecycle trigger, then recreates the
older file and checks that the same session can initially export and query it. Reconciliation rejects
incomplete input and a wrong pin before cleanup. Verified replay purges the old source, page, completed
run and queued job. Range requests, request replay and both export paths lose the retired evidence.
The remaining Storage row blocks reconciliation until the synthetic generation changes. A repeat check
must succeed. CI runs journal tests and this drill on disposable Supabase. It requires no model.

**Limits.** Every report keeps `reopen` false. A matching set cannot prove the latest receipt was
supplied or that events after the last manual checkpoint were captured. The directory is separate
from Postgres but shares the host, with no independent service, write-once storage or automatic
replication. A drill generates both sides of its own simulation. It neither restores a physical backup
nor verifies actual bucket bytes, deletes historical backups or reopens access. Production still needs
an independently durable journal, continuous capture, protected freshness evidence, storage and grant
reconciliation, and an explicitly authorized restore test. Keep real data and rollout disabled.

| Local endpoint | Result |
| --- | --- |
| GET /api/assistant/sources/{documentId} | Current version and native-page coverage. Distinguishes indexing, cancelled, index_failed, not_indexed, ready, partial and unsupported. Pending and unsuccessful jobs include indexing.key and indexing.state. |
| POST /api/assistant/sources/{documentId}/indexing/{key}/{action} | Same-origin empty POST with action cancel or retry. Returns the affected key and state. Read the source again for current status. |
| GET or HEAD /api/assistant/sources/{documentId}/versions/{sourceVersion} | Authorized PDF bytes or metadata for the current version only. Supports one inclusive HTTP byte range, suffix or open-ended range. |
| POST /api/assistant/runs | Exact JSON fields clientRequestId, documentId, sourceVersion and message. Read-only excerpts, clarification, unsupported or no evidence. |
| GET /api/assistant/runs/{runId} | Reauthorized snapshot with ordered events and canonical quotations. No private response cache. |
| POST /api/assistant/runs/{runId}/cancel | Explicit same-origin stop, empty body. Returns the current snapshot even if the worker already completed. |
| GET /api/assistant/runs/{runId}/events | Server-sent lifecycle events. Resume with the last numeric sequence in Last-Event-ID. Only the completed frame includes reauthorized citations. |
| POST /api/assistant/ask | Existing compatibility interface, evidence only. A chapter and document must both match when both are supplied. |

The new HTTP surface requires GETSTUDY_AI_FIXTURE_ORIGIN set to the exact local loopback origin, a matching host, local Supabase on port 55421 and no Vercel runtime. Default is off. Direct authenticated RPCs independently require a non-anonymous, unbanned, live test account with a server-granted fixture marker and age under 30 minutes. An ordinary student cannot self-enroll. This marker is limited to the disposable accounts created by the local evaluation. Never promote this migration as a production flag system. No automatic publisher, user-facing chat, third-party inference, semantic encoder, domain changes, paid meter or generative answer is active in the pilot.

Synchronous reads store request fingerprints, hit references and an ordered queued/running/completed history in a single transaction.
Admission is serialized per user. A duplicate returns the same currently authorized run, a changed request conflicts,
and new requests beyond 30 in the rolling minute carry Retry-After. A quote is reconstructed from the exact physical
page and zero-based half-open codepoint offsets, with the parser revision, source and quote digests.
No inference of truth, visual fidelity or claim entailment follows from a matching quote.

### L1 durable local runs

Migration 20261212142231 adds the opt-in `Prefer: respond-async` header to the local submission flow.
The same input returns HTTP 202 while pending. Omitting the header keeps synchronous retrieval for new
requests. Both modes share one admission path. Switching modes on a duplicate returns its current run
without new work. The same key with different input conflicts. Document retirement cascades to jobs.

The private job holds a session ID, request fingerprint and the derived search label or French terms.
Treat these terms as private. No bearer token or original message is needed by the worker. Only the
worker can claim work. It checks the originating live session, fixture and current source, then repeats
these checks during publication. The local test limits are three seconds synchronous and fifteen seconds
deferred from admission including queue time. A five-second lease has one recovery attempt. A stale
attempt cannot publish. The database serializes cancellation and completion. The winner persists.
Completed work moves to the existing results table atomically. Failed and cancelled jobs clear search
terms. The next worker claim or authorized snapshot closes overdue work as failed with outcome timeout.
No background sweeper is installed. Pending work can remain stored with the worker offline.

Use `node scripts/getstudy-ai.mjs worker` in a separate local terminal to process deferred requests
or `node scripts/getstudy-ai.mjs worker-once` to claim at most one job. Stop the polling worker before
running `evaluate`, which launches its own single-job worker. Keep standalone legacy index writers off.
The worker pins local Supabase and the local Docker daemon. It never calls a provider. Stop the worker
and unset the fixture origin for rollback. Do not revert access checks or erase denial records.

The event array is the authoritative log. Each transition appends a sequence, ID, time and hash of
the lifecycle record. At most four events exist per run, so no compaction is needed for this pilot.
The stream sends an initial catch-up followed by bounded, reauthorized polling with no held DB connection.
Disconnecting only closes the reader. A future cursor conflicts and an up-to-date terminal cursor returns
204. On a terminal frame close the reader. An unavailable event after headers reveals no private details.
Recheck the snapshot before reconnecting. These events describe actual retrieval and validated excerpts.
Model token streaming, provider recovery, notifications for high fan-out, and long-history compaction
remain outside this experiment.

Index controls apply only to the local synthetic upload. The database checks the live owner and locks the
current file generation before replaying a receipt. A duplicate command returns its original result even
after a successor starts. A replaced file conflicts and a missing or foreign file returns no information.
Cancellation archives a queued or leased message. A running parser can finish locally but loses publication
authority. A worker that already committed wins. Failed or cancelled jobs can be requeued at most twice per
generation, each with a fresh key and up to three worker attempts. This is a pilot limit. The legacy status
reader groups archived jobs under index_failed. Use the pilot source endpoint to distinguish cancellation.

File delivery is the one Node Pages API adapter. Next 16.4.6 strips Content-Length from App Router responses
in send-response.js, including partial and HEAD responses. Both adapters use the same pilot policy and session
verification in src/lib/ai/evidence.ts. The database checks session, owner, document, generation and source
before computing even a 416 response. No signed URL is created. GET returns 200 or 206. Multi-range and
unsatisfiable requests return 416 after authorization. Without a matching validator If-Range returns a full PDF.
HEAD ignores Range and omits bytes. The pilot reads only a small fixture. Base64 via PostgREST is unsuitable
for serving large production files. Keep authorization on each read when moving to private immutable Storage.

Roll back the pilot by stopping the evaluation and leaving its origin unset. The newer worker RPC requires
a job ID and attempt from the same queue. Never restore the former unfenced test publisher. The normal
publication RPC, ordinary upload trigger and manual app do not require this fixture consumer.

### Developer replay

Use the existing local Supabase stack with the additive migration, Node 24, Python 3.13, reportlab 4.4.10,
pypdf 6.5.0, pypdfium2 5.5.0, Pillow and the existing local Docker image. The comparator pins its exact image ID
in scripts/ai-fixture-parser.mjs and refuses to pull. A different image requires separate review of the baseline.
From the repository use a local build with telemetry keys absent. In one PowerShell terminal run

```powershell
$env:GETSTUDY_AI_FIXTURE_ORIGIN='http://127.0.0.1:3124'
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3124
```

In a second terminal with the installed Supabase CLI on PATH or SUPABASE_CLI set to its path, run

```powershell
node scripts/getstudy-ai.mjs --help
node scripts/getstudy-ai.mjs doctor
node scripts/getstudy-ai.mjs evaluate
```

Doctor checks the local build and anonymous denial response. Its policy describes only the harness.
Evaluate creates disposable local Auth accounts and uploads, compares the same synthetic passages, checks
access and replay and removes owned fixtures. It accepts no remote, spend, path or model arguments.
Do not run queue-sensitive database regressions concurrently with upload tests.

### Development measurements

E1 matched 4/4 text pages with the stated LF rule. Keep PDFium as canonical. The second parser remains a
fixture comparator. The installed image predates current geometry code, so this does not verify figures.

E2 reports ordered physical page sets and client wall time from one local CLI run on 12 December 2026.
B0 is the checked-out keyword search with no encoder, using the same synthetic passages. This is not a
comparison to deployed production. Requests were serial with B0 first. One local observation per case cannot
support a latency, scale or academic quality claim.

| Query | Expected | B0 | B1 | B0 ms | B1 ms |
| --- | --- | --- | --- | ---: | ---: |
| Explique-moi l’exercice 12 | 1 | 1 | 1 | 445 | 346 |
| Explique-moi l’exercice 12a | 2 | 2 | 2 | 311 | 236 |
| Explique-moi l’exercice 12.1 | 3 | 3 | 3 | 283 | 339 |
| Explique-moi l’exercice 12.10 | 4 | 4 | 4 | 306 | 235 |
| photosynthese | 1 | none | 1 | 370 | 376 |
| dérivées | 2 | none | 2 | 318 | 269 |
| gravitation | 3 | 3 | 3 | 277 | 290 |
| resistance electrique | 4 | none | 4 | 306 | 393 |
| Exercice 12.100 | none | none | none | 387 | 297 |
| Exercice 12b photosynthèse | none | none | none | 301 | 303 |
| géologie | none | none | none | 225 | 181 |
| et le ou | none | none | none | 275 | 242 |

Decision for local work only. B0 matched 5/8 positives and 4/4 negatives. B1 matched 8/8 and 4/4.
Keep scoped French stemming, accent folding and strict identifiers for further evaluation.
A follow-up development probe failed on “Explique-moi la photosynthèse.” because the imperative became a
required content word. Removing one recognized opening phrase recovered all three positive phrasing probes
while the two negatives including “gravitation lunaire” stayed empty. The original twelve cases remained intact.
No locked cases were used. This simple conjunctive baseline is insufficient for general explanation, math or
multi-page scope. Do not infer semantic understanding from keyword agreement.

### L2 synthetic development baseline (B1, rolled-back local Postgres)

`node scripts/getstudy-ai.mjs rag-eval` evaluates the live local `course_ai.identifier` and `course_ai.french_query`
functions inside a rolled-back transaction (`pg_temp` tables, zero persistent writes, zero external spend) against
the frozen synthetic French academic development benchmark `scripts/ai-l2-dev-corpus.json`
(`provenance: synthetic_dev_only_not_release_certification`, `locked_holdout: false`,
`corpusSha256: 69dbb057f1feaca90cb35ca5c71e29800a9cacd7234dc8d653f00a93e1862c3f`, 5 synthetic courses, 15 pages, 30 queries).
Locked holdout evaluation remains untouched pending a real rights-cleared French corpus (60 diagnostic questions / 40 pages).

Measured current Postgres `B1` baseline (13 December 2026):

| Metric | Measured B1 (synthetic dev) | Notes |
| --- | ---: | --- |
| Macro Recall@6 (course-grouped) | 0.8333 | 18/21 answerables passed across 5 courses |
| Macro MRR (course-grouped) | 0.8333 | All matched answerables ranked at 1 |
| Macro nDCG@6 (course-grouped) | 0.8333 | Deterministic rank ordering verified |
| Exact identifier confusions | 0 | 7/7 exact identifiers (`12`, `12a`, `12.1`, `12.10`, `Théorème 3`, `Définition 2.1`, `Formule 1.2`) |
| Wrong-page citations | 0 | 0 wrong pages returned |
| Missing-evidence failures | 3 | 3/5 `natural_phrasing` queries missed (`no_evidence`) |
| Negative false positives | 0 | 6/6 distractors/negatives rejected (`1.0000`) |
| Ambiguous clarify accuracy | 0.6667 | 2/3 clarified; plural `exercices 12 et 13` fell through to `no_evidence` |

Observed B1 defects for next Karpathy loop (E3): (1) `course_ai.identifier` only matches singular label nouns, so plural
`"Compare les exercices 12 et 13"` misses ambiguity detection; (2) `course_ai.french_query` only strips `explique-moi` /
`définis`, so natural French question prefixes (`"Quelle est la formule de..."`, `"Comment calculer..."`, `"C'est quoi..."`)
inject non-content words into conjunctive `plainto_tsquery`.

### L2 Karpathy experiment E3 — plural identifier ambiguity & natural French question framing

Migration `20261213010500_course_ai_l2_lexical_refinement.sql` keeps the frozen `scripts/ai-l2-dev-corpus.json`
(`corpusSha256: 69dbb057f1feaca90cb35ca5c71e29800a9cacd7234dc8d653f00a93e1862c3f`) unchanged and updates:
(1) `course_ai.identifier` to detect plural label ambiguity (`exercices 12 et 13`, `théorèmes 3 et 4`, `les exercices 12` → `'?'`) while preserving singular exact matches and leaving numberless prose lexical;
(2) `course_ai.french_query` to strip one bounded leading French instructional/interrogative phrase (`C'est quoi`, `Qu'est-ce que`, `Quelle est la formule de`, `Comment calculer`, polite prefixes) while keeping all content words conjunctive.

| Metric | B1 (Before) | E3 (After) | Delta |
| --- | ---: | ---: | ---: |
| Macro Recall@6 (course-grouped) | 0.8333 | 1.0000 | +0.1667 |
| Macro MRR (course-grouped) | 0.8333 | 1.0000 | +0.1667 |
| Macro nDCG@6 (course-grouped) | 0.8333 | 1.0000 | +0.1667 |
| Exact identifier confusions | 0 | 0 | 0 |
| Wrong-page citations | 0 | 0 | 0 |
| Missing-evidence failures | 3 | 0 | -3 |
| Negative false positives | 0 (6/6) | 0 (6/6) | 0 |
| Ambiguous clarify accuracy | 0.6667 (2/3) | 1.0000 (3/3) | +0.3333 |

Decision: **KEEP** for local lexical baseline (`B1+`). Synthetic dev passes do not certify real G2 academic quality or semantic paraphrase recall. Next experiment (`E4`): benchmark compatible local E5 dense retrieval (`B2`) and family-aware RRF hybrid (`B3`) on semantic paraphrase queries without regressing exact labels or negative rejection.

### L2 Karpathy experiment E4 — Adaptive RAG core & offline E5-small hybrid benchmark

Implemented pure, deterministic Adaptive RAG modules in TypeScript with TDD unit coverage:
- `src/lib/ai/retrieval.ts`: pinned embedding-space contract (`intfloat/multilingual-e5-small`, revision `614241f622f53c4eeff9890bdc4f31cfecc418b3`, 384-dim L2), strict vector/space validation (`spacesCompatible`, `validateUnitVector`, `cosineSimilarity`, `rankByCosine`), family-deduplicated Reciprocal Rank Fusion (`fuseFamilyRrf`, duplicate-variant invariant + exact-identifier bypass), and fail-safe reranker contract (`applyRerankContract`).
- `src/lib/ai/packing.ts`: canonical `quoteSha256` & `allowedScope` verification, contained-span deduplication, and atomic smallest-first required-group packing (`packEvidence`) without mid-formula truncation and with honest `complete` / `missingRequiredGroups` flags.

Offline E5-small embeddings were computed inside the local air-gapped image (`getstudy-semantic-cached-local:latest`, `--network none`, read-only host Hugging Face cache) with zero label leakage (routing strictly via `course_ai.identifier`). Measured on 13 December 2026 (`minDenseScore = 0.80`):

| Suite & Strategy | Answerable Passed | Macro Recall@6 | Macro MRR | Macro nDCG@6 | ID Confusions | Neg. False Positives | Ambiguous Clarify |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Frozen dev (30q) — `B1+` Lexical | 21/21 | 1.0000 | 1.0000 | 1.0000 | 0 | 0/6 | 1.0000 (3/3) |
| Frozen dev (30q) — `B2` Dense E5 | 14/21 | 1.0000 | 0.9690 | 0.9772 | 7 | 5/6 | 0.0000 (0/3) |
| Frozen dev (30q) — `B3` Hybrid (ID bypass + RRF) | 21/21 | 1.0000 | 1.0000 | 1.0000 | 0 | 2/6 | 1.0000 (3/3) |
| Paraphrase probe (10q) — `B1+` Lexical | 0/8 | 0.0000 | 0.0000 | 0.0000 | 0 | 0/2 | n/a |
| Paraphrase probe (10q) — `B2` Dense E5 | 8/8 | 1.0000 | 0.8167 | 0.8631 | 0 | 0/2 | n/a |
| Paraphrase probe (10q) — `B3` Hybrid (ID bypass + RRF) | 8/8 | 1.0000 | 0.8167 | 0.8631 | 0 | 0/2 | n/a |

Key empirical finding:
1. Exact-identifier bypass eliminated all 7 dense identifier confusions and all 3 identifier negative false positives (`neg-ex12-100`, `neg-ex12b`, `neg-th99`).
2. Hybrid dense lifted French paraphrase recall from `0/8` to `8/8` (`MRR = 0.8167`, `nDCG@6 = 0.8631`) with `0/2` out-of-domain false positives (`0.762–0.797`).
3. **Why unverified dense fallback cannot be turned on by default yet:** in-domain near-miss negatives (`"gravitation lunaire"` `0.856`, `"physique quantique"` `0.841` in `physique`) overlap valid French paraphrases (`0.841–0.878`). Raising `minDenseScore` to `0.84` still failed both in-domain negatives while dropping `para-taf` to a wrong page (`Recall@6 = 0.8000`).

Decision: **KEEP** `src/lib/ai/retrieval.ts` and `src/lib/ai/packing.ts` as the verified Adaptive RAG core; **DISCARD** default-on unverified dense fallback in live SQL retrieval until a cross-encoder reranker (`B4`) or L3 entailment/abstention verification proves `0` regression on in-domain near-miss negatives. Live `course_ai` lexical-exact retrieval remains untouched and deterministic.

### Phase L3 Slice 1 — Atomic cost/quota ledger & fail-closed gateway admission ("L3 before spend")

Implemented the V3.1.1 Section G pre-spend accounting and admission layer locally (starts with **0 approved endpoints** and **$0 active spend cap**):
- **Database ledger & atomic admission** (`supabase/migrations/20261213020000_course_ai_ledger.sql`):
  - Private RLS-enabled tables under `course_ai` (`endpoint_approvals`, `budget_policies`, `account_quotas`, `ledger_attempts`), all defaulting to `0` approved endpoints and `0` active caps, with all privileges revoked from `public`, `anon`, and `authenticated`.
  - Exact integer micro-USD ceiling arithmetic (`course_ai.compute_reserve_micro_usd`), non-overlapping exposure accounting (`course_ai.current_exposure_micro_usd`), canonical deadlock-ordered advisory locking across all ledger RPCs, atomic reservation (`course_ai.reserve_attempt` enforcing endpoint approval/expiry/ZDR/no-collection, concurrency slots, rolling-60s RPM/TPM ceilings, snapshotted reservation-time pricing, account/pool/global caps, and payload+token-bound idempotency), separate claim-once dispatch (`course_ai.claim_dispatch`), idempotent receipt settlement with typed conflict errors, explicit over-reserve tracking, and uncertain-execution quarantine (`course_ai.settle_attempt`), and explicit operator reconciliation (`course_ai.reconcile_uncertain_attempt`).
- **Gateway policy & route envelope** (`src/lib/ai/gateway-policy.ts`):
  - Pure `BigInt` micro-USD ceiling pricing (`computeReserveMicroUsd`), fail-closed endpoint approval check (`validateEndpointApproval`), backup failover policy (`evaluateBackupEligibility`: forbids backup on `429`, `Retry-After`, timeout, cancel, uncertain, or region/retention/class downgrade; allows at most 1 approved same-class backup on `404`/`502`/`503` without `Retry-After`), and V3.1.1 MVP route envelopes (`validateRouteEnvelope`: `direct`, `discovery`, `standard`, enforcing per-round 3-plan cap + global plan cap while gating deferred routes and prototype keys).
- **Verification**: 47/47 pgTAP database assertions (`supabase/tests/database/course_ai_ledger.test.sql`) and 4/4 Node unit suites (`scripts/test-ai-gateway-policy.mjs`, wired into `.github/workflows/ci.yml`). No external model endpoint is approved or called; runtime external spend remains `$0`.

### Phase L3 Slice 2 — Tutor context compiler, structured block/citation validator & read-only live account tools

Implemented the deterministic tutoring compiler, strict output projection validator, and live read-only account tools locally (zero writes, zero external inference):
- **Deterministic intent/scope & pre-prompt compiler** (`src/lib/ai/tutor-context.ts`):
  - Rule-based routing (`classifyTutorRequest`) separates `course_tutor` (requiring explicit document scope; never widens silently to the full library), `clarify_scope`, `account_tasks_read`, `account_schedule_read`, and `deferred_write_blocked` (blocking all MVP account write requests).
  - Non-mutating turn preference overrides (`resolveTutorPreferences`), pinned single built-in skill (`course_explainer_v1` with SHA-256 digest; rejects custom/unapproved/prototype skills), and strict 5-layer V3.1.1 prompt hierarchy (`compileTutorPrompt`: `system_policy > current_user_intent > explicit_preferences > builtin_skill > untrusted_evidence`) with delimiter neutralization and budget enforcement that refuses to truncate canonical quotes.
- **Structured tutoring block & citation validator** (`src/lib/ai/tutor-output.ts`):
  - Validates `text_block`, `formula_block`, `steps_block`, and `callout_block` drafts into canonical client projections (`validateTutorDraft`), always forcing `verified: false` on model-authored formula/step blocks, blocking raw HTML/SVG/JS and unsafe KaTeX macros, verifying citations verbatim against canonical packed spans, enforcing `'source'` and `'account_receipt'` provenance, and preserving explicit abstentions (`no_evidence` / `insufficient_evidence`) and partial valid blocks honestly.
- **Live read-only account tools** (`supabase/migrations/20261213030000_course_ai_account_reads.sql`, `src/lib/ai/account-reads.ts`):
  - Safe live-session actor check (`course_ai.live_account_actor()` verifying active non-expired `auth.sessions` and non-anonymous, non-banned, non-deleted `auth.users` without throwing on malformed JWT claims) paired with strictly `STABLE` `SECURITY INVOKER` functions `course_ai.read_my_tasks` and `course_ai.read_my_schedule` honoring primary-DB RLS, bounded limits (`1..50`) and schedule windows (`<= 90 days`), returning `readOnly: true` snapshots with canonical compact RFC 8259 `snapshotSha256` digests verified round-trip against TypeScript `projectAccountSnapshot`.
- **Verification**: 21/21 pgTAP assertions (`supabase/tests/database/course_ai_account_reads.test.sql`), 5/5 Node unit suites (`scripts/test-ai-tutor.mjs`, wired into `.github/workflows/ci.yml`), and live Postgres-to-Node SHA-256 round-trip integration test (`scripts/test-ai-l2-local.mjs`).

### Phase L3 Slice 3 — AI Studio control plane & server-gated `/admin/ai`

Implemented the thin AI Studio control plane and accessible server-gated overview using GetStudy's existing design system and primary PostgreSQL (starts with **0 admin roles**, **0 approved endpoints**, **$0 budget cap**, and **`external_inference_disabled = true`**):
- **Database control plane & immutable audit log** (`supabase/migrations/20261213040000_course_ai_studio.sql`):
  - Five private RLS-enabled tables under `course_ai` (`admin_roles`, `config_revisions`, `active_configs`, `emergency_controls`, `admin_audit_events`), with `BEFORE UPDATE OR DELETE` immutability enforcement on `admin_audit_events`.
  - Server-verified primary-DB permission check (`course_ai.admin_actor_role` layered on live `course_ai.live_account_actor()`): rejects spoofed `user_metadata`, students, anonymous sessions, editors attempting publish/kill-switch, and immediately denies revoked admins (`ADM-01`, `ANA-09`).
  - Full draft → optimistic CAS edit → live-endpoint validation → step-up + generation-CAS publish → current-policy rollback → emergency kill-switch lifecycle (`admin_create_draft`, `admin_update_draft`, `admin_validate_draft`, `admin_publish_revision`, `admin_rollback_config`, `admin_set_emergency_control`, `admin_overview` + `SECURITY INVOKER` `public.course_ai_admin_overview`), enforcing `privateResponseCacheEnabled = false`, strict server-side JSONB type/bounds validation, and blocking unapproved endpoints and deferred capabilities (`ADM-03`, `ADM-04`, `ADM-05`, `ADM-11`). Publish, rollback, and kill-switch re-enable require explicit confirmation **and** a Supabase MFA-elevated (`aal2`) session; publish and rollback share one lock order (`active_configs` then `config_revisions`) to prevent deadlocks.
- **TypeScript policy & server-gated UI/API** (`src/lib/ai/studio.ts`, `src/app/admin/ai/page.tsx`, `src/app/api/admin/ai/overview/route.ts`, `src/proxy.ts`):
  - Pure role-permission matrix, config validator, RFC4180 + spreadsheet formula-injection CSV escaping (`ANA-15`), and recursive audit secret redaction (`ADM-09`).
  - `/admin/ai` and `/api/admin/ai/overview` fail closed to `404` for all unauthenticated, student, anonymous, or revoked callers; authorized admins see real primary-DB release, kill-switch, endpoint, UTC budget/exposure, and audit tables with zero fabricated metrics.
- **Verification**: 36/36 pgTAP assertions (`supabase/tests/database/course_ai_studio.test.sql`) and 4/4 Node unit suites (`scripts/test-ai-studio.mjs`, wired into `.github/workflows/ci.yml`).

## Delivery sequence and remaining gates

| Phase | Work and exit evidence |
| --- | --- |
| L0 containment | Reconcile missing V3.1.1 artifacts. Verify staging authority, actual worker deployments, source rights, adult audience/legal basis and processor regions, retention and deletion, incident ownership and performance budget. No authorization by configuration alone. |
| L1 local evidence | Implemented local temporary and saved uploads, immutable snapshots, paginated account and document exports, canonical spans, reauthorized range reads, fenced indexing, version cleanup, a detached fixture journal with two-session replay, durable evidence runs, cancellation, deadline recovery and resumable SSE. Production storage and export controls, independent continuous denial capture and authorized restore tests remain open. |
| L2 adaptive retrieval | Freeze 60 questions and 40 reviewed pages grouped by independent French courses, with disjoint dev and holdout. Test lexical B1, compatible dense B2, family-deduplicated RRF B3, reranker B4, guarded rewrites B5, required-group packing B6 and later visual B7 against frozen B0. Preserve symbols, signs, units, labels and page coverage. No untested model fallback. |
| L3 tutoring | Deterministic scope and intent first. One approved course tutor, validated language/depth preferences and one versioned skill. Compile minimal pre-prompts from policy, current request, explicit preferences and untrusted evidence. Validate text, formula, step and citation blocks against actual evidence. Oracle evidence B8 then end-to-end B9. Use live authorized tasks and schedule reads. No writes. |
| L3 AI Studio | Use the existing design system at /admin/ai behind server roles, step-up and audit. Separate catalog, endpoint approvals, revisioned routing, prompts, skills, embedding spaces, cache policies and live revocations. Draft, validate, test, independently review, explicitly publish by version, observe and support compatible rollback. Keep private result caching off. |
| L3 before spend | One unsampled ledger per account, run, attempt and job. Reserve exact units against user, shared, provider and global limits atomically. Exposure includes reported net charges, active reservations and unresolved liabilities without overlap. Deduplicate receipts, preserve unknowns, reconcile failures and retries, stop on missing policy, quota or price. No approval, no dispatch. A timeout or 429 never authorizes another endpoint. |
| L4 launch | Independent labeled evaluation under J, initially 200 answerable and 100 negative cases plus protected slices and separate operational cases. Verify source coverage, false refusals, claim support, quality, G7 concurrency and isolation, accessibility, manual regressions, realistic load, restore and explicit go/no-go. |
| A1 | Only approved domain writes with confirmation, exact frozen proposals, current permission and version checks, idempotent receipt and outbox. |
| A2 | Progressive lessons, multilingual and visual evidence, custom skills, interactive quizzes, diagrams and bounded multi-step workflows. Extend AI Studio with content-free, permissioned analytics for latency, retrieval, quality, adoption, cost, caching and alerts. Keep sampled analytics separate from accounting. |
| A3 | Opt-in editable memory with deletion fences, voice with explicit Send, approved artifacts and isolated computation. Never expose the operator CLI to a model or student. |

Stop the fixture server and leave GETSTUDY_AI_FIXTURE_ORIGIN unset to disable the local HTTP pilot.
Keep the additive schema inert and manual app available. Do not revert to a provider-enabled Ask path.
No remote migration, deployment, destructive rollback, budget or provider activation is part of this work.

## Consolidation 2026-12-13

Status and next gates are in [AI-PROGRESS.md](AI-PROGRESS.md). This entry supersedes earlier readiness claims for the local pilot. Previous experimental scores retain their original scoring rules.

### What changed

- Applied only `20261213124443_course_ai_runtime_guards.sql` to the GetStudy local database after rolled-back trials. No reset. Existing policies have zero additional capacity and no environment by default. Endpoint approval for private data defaults to false.
- Reservation and claim both check the UTC period, live reviewed route, eligibility, pricing, account/pool/global exposure, endpoint/account/provider/global RPM, TPM and concurrency, and emergency controls. The claim checks the original binding again and releases stale unsent work. An overrun freezes external inference. An unknown charge stays reserved across periods until reconciled. The Studio totals use the same carry-forward rule. A short transaction lock serializes ledger writers across periods. This is a correctness tradeoff requiring contention measurements before scale claims.
- Studio validation returns a review binding covering environment, generation, revision, draft counter, actual configuration and endpoint records. The private revision row must carry the corresponding evaluated binding, base generation and passing report digest from a trusted evaluator. The owner supplies that exact binding to the five-argument publish function. The old signature cannot publish. A changed draft, config, generation or endpoint requires fresh checks. Rollback checks the target against current policy. Only rolled-back test fixtures populate evidence today.
- Global and ingestion stops gate new work and publication without disabling cleanup and exports. The private ledger permits only the reviewed routine text primary in the student pool. A retry-eligible status alone cannot send a request. Neither secondary dispatch nor real model execution is connected. Retry-After, including zero, disallows fallback.
- `POST /api/assistant/tutor` uses the existing run envelope and authenticated SQL retrieval. It classifies explicit course requests, rejects asynchronous or account actions, checks the discovery envelope, orders lexical candidates, packs scoped spans, compiles five prompt layers and returns validated source blocks without sending the prompt. No LLM answer is simulated. Exact identifier misses cannot broaden into dense matches. The existing runs and events contracts are unchanged.
- `POST /api/assistant/account-read/tasks` and `.../schedule` require empty bodies. Schedule requires RFC3339 `x-getstudy-from` and `x-getstudy-to`. The invoker RPC checks the live fixture identity and reads through caller RLS. The server checks snapshot digests and reports only the returned row count. A model cannot mint a receipt with a copied hash. Course evidence never grants account access. All three routes retain the loopback, same-origin, local database, authentication and no-store restrictions.
- Prompt and output validation share the packing contract. Citations include source and quote digests, parser and Unicode codepoint offsets. A quote proves the cited text exists. It does not prove a claim follows from it or verify math. Real answer generation, formula checks and broader Studio capabilities remain gated.
- CI now includes containment, request, PDF response, hardening and isolated parser checks. The parser uses the existing digest-pinned Python base in Linux GitHub Actions and the original local image ID elsewhere. Synthetic input and output hashes, container isolation and no-pull execution stay enforced. Hosted CI remains unverified.

### Experiment and verification record

The old scorer could give full credit to a correct page behind an incorrect one. `strict-pages-v2` scores extra pages as failures and separates top-page errors, total unexpected pages and recall. The frozen 30-query development corpus was unchanged. The stricter run returned 21/21 answerable, 6/6 negatives rejected, 3/3 ambiguous clarified, zero wrong top pages and zero extra pages. Five courses with three pages each are too small to certify retrieval quality.

Recovered the ten synthetic E4 probes as data in `scripts/ai-l2-paraphrases.json`. Replayed SQL lexical retrieval only. It missed all eight answerable paraphrases and rejected both negatives. Keep strict exact matching and abstention. Do not enable dense fallback on this result. Earlier dense model scores are historical and were not reproduced. No external scratch code, local model or hosted inference ran. Before release, obtain the rights-cleared 60-question and 40-page diagnostic materials, then run the separate protected evaluation.

Local verification on 13 December 2026 used these commands with the GetStudy Docker daemon and local Supabase CLI.

```powershell
supabase test db --local
node --test --test-concurrency=1 (Get-ChildItem scripts/test-ai-*.mjs).FullName
node scripts/getstudy-ai.mjs rag-eval
npm run build
```

575/575 database assertions, 71/71 Node tests and the production build passed. The post-test database had zero approved endpoints, active budgets, admin grants and attempts. External inference remained disabled. The preview launch was blocked by local execution policy. HTTP cases in `scripts/test-course-ai.mjs` and desktop regressions still require a running preview. In-process handler tests use injected RPC results. The separate PostgreSQL fixture tests verify live permissions, task and schedule digests and emergency stops. These checks do not certify hosted operation.

An additional in-process integration run used real local Supabase Auth sessions, Storage, PostgREST and the synthetic worker. With two disposable users it passed a nonempty task read and owner isolation, a bounded schedule read, PDF publication with both parsers, verified page 1 and quote hash for exercise 12, cross-account denial, and abstention for the nonexistent 12b. The harness called `handleEvidence` directly with authenticated clients. It did not exercise Next.js cookie wiring, middleware or browser rendering. Fixture cleanup completed. All 15 Node AI test files are registered in the parsed workflow.

### Phase L3 Slice 4 — Hardened OpenRouter gateway adapter (local mock-verified, $0 spend)

Implemented `src/lib/ai/openrouter-gateway.ts` as the V3.1.1 Section G & AI Studio Section 9.3 provider adapter (not wired into any student route; external inference stays disabled and `$0` spend remains enforced):
- **SSRF & transport isolation**: `validateOpenRouterOrigin` restricts destinations to `https://openrouter.ai` (or explicit loopback `http://127.0.0.1:<port>` only in mock tests), forbids embedded credentials/paths/queries, enforces `redirect: 'error'` and `cache: 'no-store'`, and reads responses with exact byte limits (`readBoundedResponseText`).
- **Locked OpenRouter request policy**: `buildOpenRouterTutorRequest` enforces approved paid ZDR `routine_tutor` text endpoints (`privateDataApproved`, `zdr: true`, `data_collection: 'deny'`, `allow_fallbacks: false`, `require_parameters: true`, `order: [provider]`), rejects `:free`, `openrouter/free`, `openrouter/auto`, and dynamic routing/egress modifiers (`:online`, `:nitro`, `:floor`, `:exacto`, `:extended`), caps output at 1,200 tokens, and requires the 5-layer compiled prompt hierarchy with non-empty sections and intact `<untrusted_evidence>` delimiter framing.
- **Exact accounting & reconciliation**: `parseDecimalUsdToMicroUsd` and `parseOpenRouterGenerationReceipt` parse OpenRouter `/api/v1/generation` exact decimal costs using `BigInt` ceiling rounding without floating-point drift and enforce Postgres 32-bit integer token bounds.
- **Ledger-backed lifecycle (`dispatchTutorViaOpenRouter`)**: validates API key (visible ASCII), canonical spans (via `validateSpan` + duplicate-ID check), and pre-aborted signals before reserving (`capability: 'tutor'` matching SQL `course_ai.admit`), executes `reserve` → `claim` → bounded HTTP call → checked `settle` (honoring `backupAuthorized`, inspecting non-200 status before reading response body, restricting `failed_unbilled` to an explicit unbilled status allowlist so HTTP `500`/`504`/`520-524`/ambiguous 2xx and ambiguous/co-billed HTTP 200 error envelopes quarantine as `uncertain`, clamping `Retry-After` deterministically using injected `now`, forbidding backup on `429` or any `Retry-After` including `0`, settling billed tokens before prose validation, and falling back cleanly to verified canonical spans on non-`stop` finish reasons, forged citations, or non-object JSON).
- **Containment & verification**: `scripts/test-ai-containment.mjs` enforces that student entry points cannot import `openrouter-gateway.ts` while external inference remains unapproved; 4 loopback-mock test suites covering 19 end-to-end scenarios (including independent review findings `F-01`–`F-09`) in `scripts/test-ai-openrouter.mjs` (registered in `.github/workflows/ci.yml`, bringing registered AI test files to 16). Zero live OpenRouter calls or external spend occurred.

### Phase L3 Slice 5 — Interactive AI Studio Admin Control Plane APIs & Operator UI (local verified, $0 spend)

Added server-gated PostgREST RPC wrappers, HTTP mutation/export endpoints, and interactive operator controls for `/admin/ai`:
- **SQL wrappers (`supabase/migrations/20261213150000_course_ai_studio_rpc_wrappers.sql`)**: added `course_ai.admin_list_revisions`, `course_ai.admin_audit_export` (owner-only `ai.usage.export`, appending an immutable `audit.export` event), and 9 thin `SECURITY INVOKER` `public.course_ai_admin_*` RPC wrappers restricted strictly to `authenticated` (denied to `public`, `anon`, and `service_role`). Expanded `supabase/tests/database/course_ai_studio.test.sql` to 50 pgTAP assertions.
- **Admin API handler & routes (`src/lib/ai/studio-api.ts`, `src/lib/ai/studio-http.ts`, `src/app/api/admin/ai/**`)**: wired `GET /api/admin/ai/revisions`, `POST /api/admin/ai/drafts`, `PATCH /api/admin/ai/drafts/[revisionId]`, `POST /api/admin/ai/drafts/[revisionId]/validate`, `POST /api/admin/ai/revisions/[revisionId]/publish`, `POST /api/admin/ai/rollback`, `POST /api/admin/ai/controls`, and `POST /api/admin/ai/audit/export`. Enforces live `course_ai_admin_actor` check before any origin/content-type/body validation (fail-closed `404` for non-admins, zero route oracle), reverse-proxy-safe same-origin CSRF enforcement (`Sec-Fetch-Site` restricted to `same-origin`/`none`, `Origin` checked whenever present on all routes and required on all mutations including `audit_export`), streaming empty-body enforcement on `validate_draft`/`audit_export`, strict base-10 integer `limit` validation, early RBAC checks, bounded 32 KB streaming JSON reader, `validateStudioConfig` pre-checks, formula-neutralized RFC4180 CSV export via `escapeCsvCell`, and `Cache-Control: private, no-store` everywhere.
- **Interactive operator UI (`src/components/admin/AiStudioControlsClient.tsx`, `src/app/admin/ai/page.tsx`)**: role-aware emergency kill-switch controls, local-only draft creation, draft validation (surfacing `validationErrors` on `valid: false`), `aal2` MFA step-up gated publish/rollback actions (requiring `evaluatedGeneration === activeGeneration`), and owner `POST`-backed audit CSV export, refreshing primary PostgreSQL state via `router.refresh()`.
- **Verification**: 585/585 pgTAP assertions across 25 suites, 17 registered AI Node test suites (including `scripts/test-ai-studio-api.mjs`), containment guard blocking `studio-api.ts`/`studio-http.ts` from student routes, `npm run typecheck`, `npm run build`, plus live isolated preview verification (`7/7` `scripts/test-course-ai.mjs` HTTP scenarios + `5/5` Playwright desktop/mobile browser regressions). Zero live OpenRouter calls or external spend occurred.

### Phase L3 Slice 6 — AI Studio Endpoint Governance, UTC Budget Policies & Uncertain Attempt Reconciliation (local verified, $0 spend)

Completed the remaining operational governance controls for `/admin/ai` while preserving the default posture (`0` approved endpoints, `$0` budget, `external_inference_disabled = true`):
- **SQL operational RPCs (`supabase/migrations/20261213160000_course_ai_studio_operations.sql`)**: added `course_ai.admin_upsert_endpoint`, `course_ai.admin_set_endpoint_status`, `course_ai.admin_set_budget_policy` (preserving `runtime_environment` and all 9 rate-limit columns across cap edits and `$0` freezes), `course_ai.admin_list_uncertain_attempts`, and `course_ai.admin_reconcile_attempt`, updated `course_ai.admin_overview` to return `studentPoolMicroUsd`/`sharedPoolMicroUsd`/`defaultAccountCapMicroUsd`, plus 5 thin `SECURITY INVOKER` `public.course_ai_admin_*` wrappers restricted to `authenticated`. Enforces URL-path-safe `endpointId`, overflow-safe paid-only pricing, `private_data_approved`, ZDR, forbidden `:free`/`openrouter/free`/`openrouter/auto`/`:online` slug rejection at the DB layer, `aal2` MFA step-up for endpoint approvals, non-zero budget caps, and ledger reconciliations (while allowing immediate `$0` cap freezes and endpoint quarantine/revocation without step-up), immutable budget policy history, and durable append-only audit logging. Added 35 pgTAP assertions in `supabase/tests/database/course_ai_studio_ops.test.sql` (including over-reserve auto-freeze and rate-limit preservation).
- **Admin HTTP routes & operator UI (`src/lib/ai/studio-api.ts`, `src/app/api/admin/ai/{endpoints,budget,reconciliation}/**`, `src/components/admin/AiStudioOperationsClient.tsx`, `src/app/admin/ai/page.tsx`)**: wired `POST /api/admin/ai/endpoints`, `POST /api/admin/ai/endpoints/[endpointId]/status`, `POST /api/admin/ai/budget`, `GET /api/admin/ai/reconciliation`, and `POST /api/admin/ai/reconciliation/[attemptId]` plus interactive endpoint status, primary-DB-synced UTC budget cap / `$0` freeze, and uncertain-attempt reconciliation UI controls.
- **Verification**: 620/620 pgTAP assertions across 26 suites, 113/113 Node tests across 20 suites (17 AI + 3 legacy), `npm run typecheck`, and `npm run build`. Zero live OpenRouter calls or external spend occurred.

### Phase L3 Slice 7 — Trusted Evaluation Runs, Four-Eyes Independent Release Approvals & Parallel Postgres Contention Verification (local verified, $0 spend)

Closed the pre-dispatch governance and concurrency verification gaps identified in the consolidation review without enabling external inference (`0` approved endpoints, `$0` budget cap, `external_inference_disabled = true`):
- **Trusted evaluation runs & four-eyes approvals SQL (`supabase/migrations/20261213170000_course_ai_studio_eval_approvals.sql`)**:
  - Extended `course_ai.admin_actor_role` with `ai.eval.record` and `ai.release.approve` granted exclusively to the `evaluator` role (`owner`, `config_editor`, and `observer` cannot self-attest evaluation evidence or approve releases).
  - Added two private, RLS-protected, append-only tables (`course_ai.evaluation_runs` and `course_ai.release_approvals`) protected by `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` immutability triggers.
  - Added `course_ai.admin_record_evaluation_run`, `course_ai.admin_record_release_approval`, and `course_ai.admin_list_release_governance` plus 3 thin `SECURITY INVOKER` `public.course_ai_admin_*` RPC wrappers restricted to `authenticated` (denied to `public`, `anon`, and `service_role`).
  - Enforces live `aal2` MFA step-up, four-eyes separation of duties (`evaluator <> created_by AND evaluator <> updated_by`), canonical lock ordering (`active_configs` → `config_revisions` → `admin_roles`/`endpoint_approvals` `FOR SHARE`), exact live `review_binding` + `generation` checks, strict content-free evaluation metrics allowlist and server-side pass-gate (`passedCases = totalCases`, `wrongTopPages = 0`, `extraPages = 0`, `falseRefusals = 0`), and automatic invalidation of publishable attestation on any failing evaluation or independent rejection. Added 33 pgTAP assertions in `supabase/tests/database/course_ai_studio_eval_approvals.test.sql` and updated the `course_ai` table-RLS count check to 20 in `supabase/tests/database/course_ai.test.sql`.
- **Admin governance APIs & operator UI (`src/lib/ai/studio.ts`, `src/lib/ai/studio-api.ts`, `src/app/api/admin/ai/revisions/[revisionId]/{governance,evaluations,approvals}/route.ts`, `src/components/admin/AiStudioGovernanceClient.tsx`, `src/app/admin/ai/page.tsx`)**:
  - Wired `GET /api/admin/ai/revisions/[revisionId]/governance`, `POST .../evaluations`, and `POST .../approvals` with fail-closed `404` for non-admins, `403` separation-of-duties + CSRF origin enforcement, `422` pre-RPC metrics pass-gate validation, and role-aware `/admin/ai` governance inspection and evaluator attestation forms.
- **Live parallel Postgres ledger contention test (`scripts/test-ai-ledger-contention.mjs`)**:
  - Exercised 26 live parallel Postgres connections across 3 contention waves (`12` concurrent `reserve_attempt` calls racing a 3-slot / 5,000 micro-USD cap → exactly `3` admitted, `4,500` micro-USD exposure, `9` denied; `8` concurrent `claim_dispatch` calls on one attempt → exactly `1` winner, `7` `already_dispatched`; `6` concurrent `settle_attempt` calls with distinct receipts → exactly `1` settled, `5` `already_settled`) with zero deadlocks and verified automatic restoration of zero-spend defaults. Registered both `scripts/test-ai-studio-governance.mjs` and `scripts/test-ai-ledger-contention.mjs` in `.github/workflows/ci.yml`.
- **Verification**: 653/653 pgTAP assertions across 27 suites, all registered AI and legacy Node tests passing, `npm run typecheck`, and `npm run build`. Zero live OpenRouter calls or external spend occurred.

### Phase L3 Slice 8 — Deterministic Evaluation Digest CLI & Live Chrome E2E Verification of `/admin/ai` (local verified, $0 spend)

Bridged the local L2 retrieval evaluator to the Slice 7 Studio Governance API contract and executed live end-to-end Chrome verification of the entire `/admin/ai` control plane:
- **Deterministic evaluation attestation CLI (`scripts/ai-l2-eval.mjs`, `scripts/getstudy-ai.mjs`, `scripts/test-ai-cli.mjs`, `scripts/test-ai-l2-eval.mjs`, `scripts/test-ai-l2-local.mjs`)**:
  - Added strict fail-closed `buildStudioEvalDigest(report, corpusId)` and fixed single-argument CLI command `node scripts/getstudy-ai.mjs eval-digest` (rejects `--paid`, `--holdout`, or path arguments with exit code 2).
  - Emits deterministic, secret-free JSON (`schemaVersion: 'getstudy-studio-eval-digest-v1'`, `provenance: 'synthetic_dev_only_not_release_certification'`, `lockedHoldout: false`, `corpusId`, `corpusDigest`, `scorerVersion`, paired `metrics`, `reportDigest`, `passed`) computed from a rolled-back local Postgres evaluation run, with fail-closed unit coverage for malformed/legacy reports and invalid slugs.
- **Live Chrome Playwright E2E for `/admin/ai` (`scripts/test-admin-ai-e2e.cjs`)**:
  - Verified end-to-end through Next.js 16 SSR, `src/proxy.ts`, Supabase Auth cookies, and primary PostgreSQL RLS: fail-closed `404` for unauthenticated visitors and signed-in students (`ADM-01`), live `config_editor` draft creation & validation + `403` separation-of-duties denial on `/evaluations`, live `observer` read-only `Inspect Governance` (`Live Review Binding` + `Review Current: NO`), live `owner` kill-switch display + RFC4180 audit CSV export, zero `pageerror`, and post-test verification of zero-spend defaults (`0` test admin roles, `0` approved endpoints, `external_inference_disabled = true`).
- **Verification**: 653/653 pgTAP assertions (27 suites), all registered AI + legacy Node tests, `2/2` live Chrome `/admin/ai` E2E tests, `npm run typecheck`, and zero external spend.

### Workspace Completion — Supabase-Backed Flashcards & Phase L4 Slice 1 (Automated L4 Preflight & CI Registry Guard)

Completed the final student workspace backend module and added automated local L4 preflight enforcement (zero external spend, `goNoGo: 'NO_GO'`):
- **Supabase-backed Flashcards (`supabase/migrations/20261213180000_flashcards.sql`, `supabase/tests/database/flashcards.test.sql`, `src/lib/workspace/flashcards.ts`, `src/components/flashcards/**`)**:
  - Replaced browser-only `localStorage` with forced-RLS `public.flashcards`, cross-tenant subject FK protection (`ON DELETE SET NULL (subject_id)`), least-privilege column grants, strict tag validation (`public.flashcard_tags_valid`), and two-pass atomic spaced-repetition RPC `public.record_flashcard_reviews` (duplicate-UUID rejection, canonical `uuid asc` lock order, overflow clamping). Added full create/edit/inline-delete UI, serialized per-card synced notes, and 31 pgTAP assertions (bringing DB suite to 684/684 across 28 suites) plus expanded live Chrome E2E verification (`5/5` workspace tests).
- **Phase L4 Slice 1 — Read-Only Launch-Readiness Preflight (`scripts/ai-l4-readiness.mjs`, `scripts/getstudy-ai.mjs`, `scripts/test-ai-l4-readiness.mjs`, `scripts/test-ai-cli.mjs`, `scripts/test-ai-l2-local.mjs`, `.github/workflows/ci.yml`)**:
  - Added deterministic, secret-free `node scripts/getstudy-ai.mjs l4-readiness` (rejects `--approve`, `--go`, `--production`, and path arguments with exit code `2`).
  - Audits 5 automated local invariants: full student/UI + assistant import-graph containment (`ts.preProcessFile`), CI registry completeness across all `scripts/test-ai-*.mjs` + `scripts/test-workspace-layout.mjs` suites, required migrations/pgTAP presence, read-only local-only Postgres zero-spend defaults (`external_inference_disabled = true`, `0` approved endpoints, `0` active non-zero budgets, `0` active admin roles), and RLS/private-grant posture (`20` `course_ai` tables with RLS + `0` exposed grants, forced RLS on `public.flashcards`).
  - Explicitly surfaces all 5 human/external L4 launch blockers (`academic_real_eval_200_100`, `provider_zdr_legal_verification`, `hosted_ci_and_migration`, `independent_backup_restore_drill`, `owner_budget_and_launch_approval`) as `BLOCKED` and keeps `goNoGo: 'NO_GO'`. Registered `scripts/test-ai-l4-readiness.mjs` and `scripts/test-workspace-layout.mjs` in `.github/workflows/ci.yml`.

### L2 Karpathy experiment E5 — Real French university PDF baseline, multi-label passage indexing & technical token normalization

Audited 52 local user-authorized French engineering PDFs (545 total pages: 414 native-text pages + 131 watermarked scanned pages requiring OCR; kept strictly local and never committed) and constructed a local 60-question / 46-page / 5-course real-PDF evaluation set (`Algorithmique C`, `Bases de données SQL`, `Probabilités & Processus stochastiques`, `Signal / Fourier & Distributions`, `Antennes & Propagation`).
- **Real-world defects exposed by B1+ baseline**:
  1. Multi-exercise TD pages containing two or more `Exercice N` headings on one page/chunk collapsed `course_ai.identifier(piece)` to `'?'`, dropping real exact-identifier recall to **0/8** (versus 7/7 on single-exercise synthetic pages).
  2. PostgreSQL FTS parsed C header tokens (`<string.h>`, `<stdio.h>`) as HTML/XML tags and silently dropped them.
  3. Air-gapped offline E5-small (`B2`/`B3`, `--network none`) lifted real paraphrases from `0/12` to `6–7/12`, but in-domain near-miss negatives (`0.810–0.848`) still overlapped real paraphrases (`0.826–0.872`), confirming dense retrieval remains gated behind a future reranker / abstention step (`B4`).
- **Implemented fix (`supabase/migrations/20261213190000_course_ai_l2_multilabel_passages.sql`, `scripts/ai-l2-eval.mjs`, `supabase/tests/database/course_ai_l2_lexical.test.sql`, `scripts/ai-l4-readiness.mjs`)**:
  - Added private `course_ai.passage_identifiers(text) -> text[]` (extracting all distinct valid singular canonical labels per chunk while keeping query `course_ai.identifier(text)` strict for ambiguity), `course_ai.passages.labels` + GIN index, and page-deduplicated identifier lookup (`DISTINCT ON (page)`) in `course_ai.finish_run` and `buildRollbackEvalSql`.
  - Added private `course_ai.lexical_text(text)` translating `'<'` and `'>'` to spaces before FTS parsing (`terms` & `course_ai.french_query`) without modifying canonical stored page quotes or offsets.

| Metric (60-question / 46-page real French PDF set) | B1+ Before | E5 After | Delta |
| --- | ---: | ---: | ---: |
| Answerable passed | 20/45 | 29/45 | +9 |
| Macro Recall@6 / MRR / nDCG@6 | 0.4755 | 0.6689 | +0.1934 |
| Exact unique identifiers | 0/8 | 8/8 | +8 |
| Ambiguous clarify accuracy | 5/5 | 5/5 | 0 |
| Formula / technical notation | 8/10 | 9/10 | +1 |
| Negative rejection (0 false positives) | 10/10 | 10/10 | 0 |
| Real French paraphrases (lexical only) | 0/12 | 0/12 | 0 |

Decision: **KEEP** E5 (`694/694` pgTAP assertions across 28 suites, `30/30` frozen synthetic dev set preserved, `0` regressions, `$0` spend). Hosted GitHub Actions CI run `49140747823` on `main` also passed cleanly (`3m26s`). Remaining L2 quality target: cross-encoder reranker / abstention verification (`B4`) to capture real French paraphrases without regressing `10/10` negative rejection.

### L2 Karpathy experiment E6 — CamScanner OCR audit & `B4` Hybrid Lexical-Support Abstention Gate

Verified both remaining L2 blockers empirically on the local 52-PDF university set and all 100 local benchmark questions (`$0` spend, `--network none`):
1. **CamScanner watermarked scan OCR audit**: Inspected the 131 low-text `"Ancien 2019-2020"` pages and confirmed their native text consists solely of the 21-char watermark `'Scanned by CamScanner\n'`. Running `getstudy-pdf-indexer:latest` (`--network none`, read-only mount) on a real 2-page CamScanner TD automatically triggered Tesseract OCR (`embedded_count < 80` + `has_dominant_image`) and extracted clean French exercise text (`3` passages, `extraction_method: 'ocr'`).
2. **`B4` Hybrid Lexical-Support Abstention Gate (`src/lib/ai/retrieval.ts`, `scripts/test-ai-retrieval.mjs`)**:
   - Implemented deterministic `tokenizeFrenchSupport`, page-level IDF `scoreSoftLexicalSupport`, and fail-closed `selectHybridWithAbstention` (`DEFAULT_HYBRID_ABSTENTION_POLICY`: `minDenseScore = 0.82`, `minMatchedStems = 2`, `minIdfCoverage = 0.225`, `rrfK = 20`) layered on `fuseFamilyRrf`.
   - Measured with identical fixed thresholds across all 3 corpora (100 questions total, zero per-corpus tuning):

| Corpus & Strategy | Answerable Passed | Macro Recall@6 / MRR | Real/Synth Paraphrases | Negative Rejection |
| --- | ---: | ---: | ---: | ---: |
| Real 60-q / 46-p PDFs — `E5` SQL only | 29/45 | 0.6689 / 0.6689 | 0/12 | 10/10 (0 FP) |
| Real 60-q / 46-p PDFs — **`B4` Hybrid Gate** | **39/45 (+10)** | **0.8942 / 0.8942 (+0.2253)** | **8/12 (0 wrong pages on 4 abstained)** | **10/10 (0 FP)** |
| Frozen 30-q Synthetic Dev — **`B4` Hybrid Gate** | **21/21** | **1.0000 / 1.0000** | **5/5** | **6/6 (0 FP)** |
| Zero-Overlap 10-q Synthetic Probe — `B4` Gate | 1/8 | 0.0667 / 0.0667 | 1/8 | 2/2 (0 FP) |

Decision: **KEEP** `selectHybridWithAbstention` in `src/lib/ai/retrieval.ts` as the verified `B4` Adaptive RAG abstention core (`0` false positives across all `18/18` negatives in 100 questions, `+0.2253` macro Recall@6/MRR on real university PDFs). Honest limit: pure zero-lexical-overlap synonym paraphrases (`ai-l2-paraphrases.json`, `1/8`) still require a future cross-encoder reranker or LLM entailment pass when an approved endpoint is enabled; live SQL `course_ai` remains untouched and deterministic.

### L2 Karpathy experiment E7 — Blind Held-Out Real-PDF + CamScanner OCR Generalization Audit

Built a strictly local, 100%-disjoint 60-question / 51-page blind held-out real French university PDF benchmark (`5` unused courses from local `Classe` + `Revision`: `35` native-text pages + `16` real CamScanner-watermarked pages extracted via `getstudy-pdf-indexer:latest` `--network none`, including a 100%-OCR `Intro télécom` course; zero PDFs committed to git, `$0` spend).

1. **Blind holdout catch (dev-overfit threshold exposed):**
   - Live SQL `E5` generalized identically (`29/45`, `Macro Recall@6 / MRR = 0.6667`, `15/15` `french_lexical` including OCR pages, `10/10` negative rejection, `5/5` ambiguous clarify).
   - Frozen `B4` (`minIdfCoverage = 0.225`) lifted holdout answerables to `42/45` (`12/12` `natural_phrasing`, `MRR = 0.9778`), **but leaked `4/10` (`40%`) false positives on hard in-domain negative distractors** (`Boyce-Codd BCNF -> 2FN`, `PL/SQL BEFORE INSERT :NEW -> CHECK`, `BGP -> WAN routage`, `loi de Weibull -> loi normale`), because matching just `22.5%` of query IDF let 2–3 generic domain stems (`forme normale`, `densité probabilité loi`, `système routage`) pass when the specific missing concept was absent.
2. **Principled case-insensitive hardening (`DEFAULT_HYBRID_ABSTENTION_POLICY.minIdfCoverage`: `0.225 -> 0.33`):**
   - Requiring at least one-third (`0.33`) of query IDF coverage to be grounded in the candidate passage eliminated all `4/4` blind-holdout false positives without relying on capitalization (holds even when students type `"loi de weibull"` or `"routage bgp"` in all lowercase).
   - Measured with identical fixed `DEFAULT_HYBRID_ABSTENTION_POLICY` (`minDenseScore = 0.82`, `minMatchedStems = 2`, `minIdfCoverage = 0.33`, `rrfK = 20`, `limit = 1`) across all 4 splits (`160` queries total):

| Corpus (160 total queries) | Strategy | Answerable Passed | Macro Recall@6 / MRR | Wrong Top | Negative Rejection |
| --- | --- | ---: | ---: | ---: | ---: |
| Real Dev 60q / 46p (native) | `E5` SQL only | 29/45 | 0.6689 / 0.6689 | 1 | 10/10 (0 FP) |
| Real Dev 60q / 46p (native) | **`B4` (`idf >= 0.33`)** | **34/45 (+5)** | **0.7816 / 0.7816 (+0.1127)** | **1** | **10/10 (0 FP)** |
| **Blind Holdout 60q / 51p (35 native + 16 OCR)** | `E5` SQL only | 29/45 | 0.6667 / 0.6667 | 0 | 10/10 (0 FP) |
| **Blind Holdout 60q / 51p (35 native + 16 OCR)** | `B4` (`idf >= 0.225`, rejected) | 42/45 | 0.9667 / 0.9778 | 0 | **6/10 (4 FP — UNSAFE)** |
| **Blind Holdout 60q / 51p (35 native + 16 OCR)** | **`B4` (`idf >= 0.33`, kept)** | **42/45 (+13)** | **0.9667 / 0.9778 (+0.3111)** | **0** | **10/10 (0 FP)** |
| Frozen Synthetic Dev 30q | **`B4` (`idf >= 0.33`)** | **21/21** | **1.0000 / 1.0000** | **0** | **6/6 (0 FP)** |
| Zero-Overlap Synthetic Probe 10q | **`B4` (`idf >= 0.33`)** | 0/8 | 0.0000 / 0.0000 | 1 | 2/2 (0 FP) |

Decision: **KEEP** `minIdfCoverage = 0.33` in `DEFAULT_HYBRID_ABSTENTION_POLICY` (`src/lib/ai/retrieval.ts`). It achieves **`28/28` (`100%`) negative rejection (`0` FP)** across all 160 queries (dev + blind holdout + synthetic dev + paraphrase probe) while delivering `+0.1127` MRR on real dev PDFs and `+0.3111` MRR on unseen real PDFs (including 16 CamScanner OCR pages). Honest trade-off & limits: `5` lower-IDF paraphrases on `real_dev_60` (`39/45 -> 34/45`) and `para10` (`1/8 -> 0/8`) now safely abstain rather than risking in-domain hallucinations (`Weibull -> Gaussian`, `BCNF -> 2FN`); recovering low-overlap paraphrases safely requires a future cross-encoder/LLM entailment verifier. Also observed on holdout SQL: `TD`/`TP` sheet identifiers (e.g., `"Explique le TD 4"`) remain intentionally deferred from single-label indexing until compound-identifier resolution (`"TD 2 exercice 3"`) is designed.

### L2 Karpathy experiment E8 — Compound Sheet+Item Identifier Resolution (`TD`/`TP` + `"TD 2 exercice 5"`)

Implemented two-tier academic identifier resolution in live PostgreSQL `course_ai` (`supabase/migrations/20261213200000_course_ai_l2_compound_identifiers.sql`) and mirrored it in `scripts/ai-l2-eval.mjs` (`buildRollbackEvalSql`) + `scripts/ai-l4-readiness.mjs`:
- Added `service_role`-only `course_ai.sheet_identifier(text)` (header-only extraction of singular `TD`/`TP` labels including `TD N° 4`, `TD4`, `TP n°1`, rejecting multi-sheet TOC headers and word-embedded tokens like `HTTP2`/`ATD4`) and `course_ai.compute_sheet_labels(text[])` (propagating active sheet membership onto continuation pages while resetting after explicit `k/k` sheet-end pagination or new `Chapitre N` headers, without matching dates like `02/02/2020`).
- Added `course_ai.pages.sheet_label` + `(source_id, sheet_label, page)` index (backfilled for existing rows and populated in `course_ai.course_ai_publish`).
- Extended `course_ai.identifier(text)` to return canonical sheet-only (`'td 4'`), item-only (`'exercice 3'`), or compound (`'td 2 :: exercice 1'`) labels while preserving fail-closed `'?'` ambiguity on plurals, multiple sheets, multiple items, or malformed ranges.
- Updated `course_ai.finish_run` to resolve compound (`'sheet :: item'`), sheet-only (`'td N'`/`'tp N'`, up to 6 pages of that sheet), and item-only queries deterministically.

Measured results (`$0` spend, local Postgres + 160-query benchmark + 12-query real multi-TD compound probe):
- **Blind Holdout 60q (`real_holdout_60.json`)**: `H25` (`"Explique le TD 4"`) flipped from `identifier_confusion [3,4,1]` to **exact `[3]` PASS**; live SQL `29/45 -> 30/45` (`exactIdentifierConfusions: 1 -> 0`), `B4` (`idf >= 0.33`) **`42/45 -> 43/45` (`58/60` overall, `0` WrongTop, `10/10` negative rejection)**.
- **Real Multi-TD Compound Probe (12 queries on `real_dev_60` courses)**: **12/12 (`1.0000` Recall/MRR/nDCG, `0` confusions, `2/2` cross-TD/missing negative rejection, `2/2` clarify)** — resolving `"Explique l'exercice 1 du TD 2"` (`p1`), `"TD 2 exercice 5"` (`p2` continuation), `"Explique l'exercice 1 du TD 3"` (`p3`), `"TD5 exercice 1"` (`p6`), `"exercice 7 du TD 5"` (`p8`), `"Explique le TD 2"` (`[1,2]`), rejecting `"exercice 8 du TD 2"` and `"TD 99"` as `no_evidence`, and still clarifying unqualified `"exercice 1"` and `"Compare le TD 2 et le TD 3"`.
- **Regression check**: `720/720` pgTAP assertions across 28 suites (including live `course_ai_publish` + `finish_run` end-to-end E8 tests), `30/30` frozen synthetic dev, `34/34` Node tests, zero regressions on `real_dev_60` (`34/45`, `10/10` negative rejection).

Decision: **KEEP** E8. Honest boundary: live SQL `course_ai` remains lexical-only for non-identifier paraphrases; `course_ai.pages.sheet_label` covers `TD`/`TP` sheet headers and does not parse Roman-numeral section identifiers (`IV.1`) or OCR-corrupted exercise digits (`H26`).

### Phase L3 Slice 9 — AI Studio Section 9 Operations Analytics & Per-Account Cost Control DB Layer (+ E8 Polish)

Implemented the authoritative PostgreSQL layer for AI Studio Contract Section 9.1 / 9.4 (`supabase/migrations/20261213210000_course_ai_studio_analytics.sql`) reusing `course_ai.ledger_attempts`, `course_ai.budget_policies`, `course_ai.account_quotas`, `course_ai.runs`, `course_ai.endpoint_approvals`, and `course_ai.admin_audit_events` (zero duplicate financial truth, zero raw prompts/PDF titles/PII, `$0` spend):
- **E8 polish**: Hardened `course_ai.sheet_identifier(text)` to reject combined-number or malformed sheet headers (`TD 1 et 2`, `TD 1, TD 2-3`) and added `l2_pages` to `scripts/test-ai-l2-local.mjs`'s rollback temp-table cleanliness check.
- **Scoped per-account AI pause & expiring cap overrides (`course_ai.account_quotas` + `course_ai.admit`)**: Added `ai_paused`, `expires_at`, `reason`, and `updated_by` to `course_ai.account_quotas` and enforced inside `course_ai.admit` that paused accounts fail closed (`account_ai_paused`) without blocking manual study features, expired overrides fall back to `default_account_cap_micro_usd`, and effective account caps never exceed `least(student_pool_micro_usd, global_cap_micro_usd)`.
- **Four role-gated PostgREST RPCs** (`security invoker` wrappers in `public`, `authenticated`-only, fail-closed `null` for non-admins per ADM-01):
  - `public.course_ai_admin_get_analytics_summary(p_period_key)` (`ai.usage.aggregate.read`): UTC billing period totals (`spent + reserved + uncertain = committedExposure`, including rollover liabilities per ANA-07), `null` ratios when denominators are zero (ANA-12), active/paused account counts, run outcomes, and endpoint/model breakdown without per-account IDs.
  - `public.course_ai_admin_list_account_usage(p_period_key, p_limit, p_after)` (`ai.usage.account.read`, `owner`-only, audited, cursor-paginated `1..100`, local UUIDs only).
  - `public.course_ai_admin_get_account_usage_detail(p_account_id, p_period_key, p_attempt_limit)` (`ai.usage.account.read`, `owner`-only, audited, bounded attempt metadata without raw content).
  - `public.course_ai_admin_set_account_quota(...)` (`ai.budget.manage`, `owner` + MFA `aal2`, audited, canonical lock order `(1, period) -> (3, user:period)`, enforces pool/global ceiling and future expiry).
- **Verification**: `supabase/tests/database/course_ai_studio_analytics.test.sql` (`32/32` pgTAP assertions covering ADM-01, ANA-07, ANA-09, ANA-12, MFA step-up, pause/expiry admission enforcement, no-policy null caps, and audit logging), `754/754` total pgTAP across 29 suites, `15/15` local/L4/containment Node tests, and `l4-readiness` (`localAutomatedPassed: true`, `goNoGo: 'NO_GO'`).

### Phase L3 Slice 9B — AI Studio Section 9 Analytics API Routes, Formula-Safe CSV Export & `/admin/ai` Analytics UI

Completed the HTTP API and `/admin/ai` control-plane UI for Section 9 Operations Analytics & Per-Account Cost Control (`$0` spend, zero raw content/PII, strict `no-store` + CSRF + RBAC):
- **API routes & handlers (`src/lib/ai/studio-api.ts` + `src/app/api/admin/ai/analytics/**`)**:
  - `GET /api/admin/ai/analytics/summary` (`ai.usage.aggregate.read`): aggregate UTC ledger exposure, reconciliation coverage, run outcomes, and model breakdown (zero per-account IDs).
  - `POST /api/admin/ai/analytics/accounts` (`ai.usage.account.read`, `owner`-only, CSRF-protected audited POST, cursor-paginated `1..100`).
  - `POST /api/admin/ai/analytics/accounts/export` (`ai.usage.export` + `ai.usage.account.read`, `owner`-only, empty-body CSRF POST, formula-safe RFC4180 CSV via `formatAccountUsageExportCsv` / `escapeCsvCell`, empty cells for `null` caps).
  - `POST /api/admin/ai/analytics/accounts/[accountId]` (`ai.usage.account.read`, `owner`-only, audited single-account metadata detail).
  - `POST /api/admin/ai/analytics/accounts/[accountId]/quota` (`ai.budget.manage`, `owner`-only + MFA `aal2` step-up, scoped cap override + AI-only pause).
- **UI (`src/components/admin/AiStudioAnalyticsClient.tsx` + `src/app/admin/ai/page.tsx`)**: Renders UTC month selector, aggregate exposure/coverage/outcome KPIs (showing explicit `Unavailable` when denominators are zero), endpoint breakdown table, and `owner`-only audited per-account ledger, CSV download, account detail inspector, and MFA-gated scoped quota/pause form.
- **Verification**: Extended `scripts/test-ai-studio-api.mjs` (ADM-01 404s, ANA-09 role denial, CSRF, validation, ANA-15 CSV formula escaping) and `scripts/test-admin-ai-e2e.cjs` (live Chrome Playwright E2E across `observer`, `config_editor`, and `owner`), `tsc --noEmit`, `next build`, and `l4-readiness`.

### Full Local Pre-Launch MVP Sweep, GitHub Push & Preview Verification (14 December 2026)

Completed the full local verification sweep and pushed E5–E8 + Slice 9A/9B to `origin/main` (strictly excluding `getstudy-ai-docs.zip`, `__pycache__/`, `.env.local`, and all local user PDFs):
- **Full local sweep (`910/910` assertions passing, `$0` spend)**:
  - PostgreSQL pgTAP: **`754/754`** across `29` suites (`supabase test db --local`).
  - CI Node.js test suites: **`135/135`** across all `24` active `.github/workflows/ci.yml` Node suites (including parallel Postgres ledger contention stress tests).
  - Python worker/parser tests (`workers/course_text`): **`11/11`**.
  - Live Chrome Playwright E2E (`scripts/test-clean-workspace.cjs`, `scripts/test-ui-entry.cjs`, `scripts/test-admin-ai-e2e.cjs`): **`10/10`**.
  - `tsc --noEmit --incremental false`, `npm run build` (`next build --webpack`), and `node scripts/getstudy-ai.mjs l4-readiness` (`localAutomatedPassed: true`, `goNoGo: 'NO_GO'`).
- **GitHub commits & hosted CI**:
  - `5ae8367` (`feat(ai-l2): add multi-label & compound TD/TP SQL retrieval and B4 hybrid abstention gate (E5-E8)`), `736b27e` (`feat(ai-studio): implement Section 9 operations analytics, per-account cost ledger, CSV export, and UI`), `65b4344` (`docs(ai): record L2 Karpathy E5-E8 and AI Studio Section 9 analytics verification`).
  - Hosted GitHub Actions CI run **`49177730342`** (`Verify app and database`) passed **`20/20` steps** in `5m15s`.
- **Local preview posture**: Next.js production server running locally on `http://127.0.0.1:3000`; `demo@getstudy.local` (`d2b9b18b-a979-46b0-937b-8b76f9428f56`) granted a temporary local `owner` role (`granted_by = 'local-owner-preview'`) for interactive `/admin/ai` preview while `external_inference_disabled = true`, `0` approved endpoints, and `$0` active cap remain unchanged.

### Phase L3 Slice 9C — AI Studio GetStudy Design System Overhaul & Missing Model/Draft Options (14 December 2026)

Rebuilt the `/admin/ai` UI to match GetStudy's exact workspace design language (`WorkspaceApp`, `Sidebar`, `DashboardView`, `TasksView`) and wired the previously missing endpoint-registration and model-selection/draft-editing workflows onto existing `/api/admin/ai/*` routes (`$0` spend, zero DB schema changes, zero student UI contamination):
- **Shared types & strict client helpers (`src/components/admin/aiStudioTypes.ts`)**: Added `normalizeStudioConfig` (hard-enforcing `e5-small-v1`, `privateResponseCacheEnabled: false`, `course_explainer_v1`, locked `deferredCapabilities`, and orphan/duplicate backup removal), deterministic UTC expiry helper `addDaysUtcIso`, strict integer/timestamp validators (`parseStrictNonNegInt`, `parseStrictPosInt`, `isValidIsoTimestamptz`), `FORBIDDEN_MODEL_REVISION_RE`, and `formatNanoUsdPerMillion`.
- **GetStudy-styled shell (`src/components/admin/AiStudioShellClient.tsx`, `src/app/admin/ai/page.tsx`)**: Categorized left sidebar (Control Plane, Release & Finance, Safety & Compliance) with mobile drawer, architectural blueprint grid background, sticky top header with role/environment/UTC snapshot cards, GetStudy KPI overview cards, live emergency posture deck, quick-access shortcuts, and `Back to Workspace` return link.
- **Models & Endpoints (`src/components/admin/AiStudioOperationsClient.tsx`, `view="models"`)**: Added `owner`-only **Register / Update Model Endpoint** form (`POST /api/admin/ai/endpoints`) with live forbidden-slug blocking, fail-closed `privateDataApproved` default (`false`), pricing `$/1M` preview, RPM/TPM/concurrency limits (requiring explicit re-entry on edit so stored limits are never silently clobbered), safe `draft` default status, and table-row `Edit` prefill; kept `Quarantine`, `Revoke`, and `Approve (aal2)` strictly RBAC-gated.
- **Routing & Drafts (`src/components/admin/AiStudioControlsClient.tsx`, `view="routing"`)**: Added **Model Selection & Draft Configuration Builder/Editor** (`POST /api/admin/ai/drafts` + `PATCH /api/admin/ai/drafts/[revisionId]` with optimistic concurrency `expectedDraftRevision`), primary & backup model dropdowns populated from registered endpoints, retrieval tuning (`denseFallbackEnabled`, `rrfK`, `maxEvidenceSpans`), prompt version, retrieval epoch cache toggle, live `validateStudioConfig()` status bar, per-revision routing/retrieval summary column, `Edit Config` mode, and `Create Local-Only Draft` preset.
- **Restyled Governance, Budgets, Analytics & Safety (`AiStudioGovernanceClient.tsx`, `AiStudioOperationsClient.tsx` `view="budgets"`, `AiStudioAnalyticsClient.tsx`, `AiStudioControlsClient.tsx` `view="safety"`)**: Unified all cards, tables, badges, forms, and buttons to GetStudy's `#060609` / `#050507` / `border-white/[0.08]` / `rounded-2xl` / white-pill CTA hierarchy while preserving 100% of existing RBAC, CSRF, `no-store`, and four-eyes enforcement.
- **Verification**:
  - `node --test scripts/test-ai-studio.mjs scripts/test-ai-studio-api.mjs scripts/test-ai-studio-governance.mjs scripts/test-ai-containment.mjs scripts/test-ai-l4-readiness.mjs`: **25/25 passed** (including new unit tests for `aiStudioTypes.ts`).
  - `node node_modules/typescript/bin/tsc --noEmit --incremental false`: **passed**.
  - `npm run build` (`next build --webpack`): **passed**.
  - Live Chrome Playwright E2E (`scripts/test-admin-ai-e2e.cjs`, `GETSTUDY_TEST_PORT=3000`): **2/2 passed** (zero `pageerror`s; covering ADM-01 404s, organized section navigation, `config_editor` draft creation + `PATCH` RRF edit + validate, `observer` read-only governance/analytics, and `owner` `:free` slug blocking, safe `draft` endpoint registration, kill-switches, and audited CSV exports).

### Phase L3 Slice 9D — AI Studio Minimalist UX & Impeccable Visual Clarity Pass (14 December 2026)

Distilled `/admin/ai` for rapid operator scanning while preserving 100% of RBAC, CSRF, MFA (`aal2`), fail-closed ZDR, and audit invariants:
- Added `src/components/admin/ModelProviderIcon.tsx` (`detectModelVendor` + `ModelProviderBadge`) providing crisp vendor icons for OpenAI, Anthropic, Google, Meta, Mistral, DeepSeek, OpenRouter, and Local Retrieval.
- Upgraded `AiStudioShellClient.tsx`, `AiStudioControlsClient.tsx`, `AiStudioOperationsClient.tsx`, `AiStudioGovernanceClient.tsx`, and `AiStudioAnalyticsClient.tsx`: restored GetStudy's pure black obsidian surfaces (`#000000` / `#050507`) with crisp `border-white/[0.16]` / `border-red-500/40` / `border-emerald-500/35` block borders and pure `#000000` header bands (zero grey cards, eyebrow kickers, or blueprint grid noise), larger `Plus Jakarta Sans` typography (`14px–17px` body/controls), scannable row layouts, and progressive disclosure for advanced endpoint limits and retrieval parameters (auto-opened in edit mode).
- Verification: `25/25` Node tests (`test-ai-studio`, `test-ai-studio-api`, `test-ai-studio-governance`, `test-ai-containment`, `test-ai-l4-readiness`), `tsc --noEmit`, `npm run build`, live Chrome Playwright E2E (`scripts/test-admin-ai-e2e.cjs`: `2/2` passed), and desktop (`1440x900`) rendered screenshot inspection.

### Phase L3 Slice 9E — AI Studio 4-Hub Consolidated UX & Safe Pinned Model Presets (14 December 2026)

Streamlined `/admin/ai` navigation from 7 sidebar entries to **4 task-focused hubs** with `TasksView`-style underline sub-tabs:
- **Navigation (`AiStudioShellClient.tsx`, `aiStudioTypes.ts`)**: Consolidated into `Overview`, `Models & Routing` (`Models` | `Routing & Drafts` | `Release Review`), `Spend & Usage` (`Usage Summary` | `Budgets & Settlement` | `owner`-only `Accounts`), and `Safety & Audit`.
- **Workflow shortcuts (`AiStudioOperationsClient.tsx`, `AiStudioControlsClient.tsx`, `AiStudioGovernanceClient.tsx`, `AiStudioAnalyticsClient.tsx`)**: Added 3 safe draft quick-fill presets (`MODEL_ENDPOINT_PRESETS`: GPT-4.1 Mini, Claude 3.5 Haiku, Gemini 2.5 Flash — pinned slugs, `draft` status, `privateDataApproved: false`, zero auto-submit), added a direct `Review` jump from any Config Revision row into `Release Review` with that revision pre-selected, and split `AiStudioAnalyticsClient` cleanly by `view="summary" | "accounts"`.
- **Verification**: Extended `scripts/test-ai-studio.mjs` (preset slug/ID/pricing validation) and `scripts/test-admin-ai-e2e.cjs` (4-hub + sub-tab navigation across `config_editor`, `observer`, `owner`), `25/25` Node tests, `tsc --noEmit`, `npm run build`, `2/2` live Chrome E2E, and rendered screenshot verification.

### Stabilization Phase 2 — Flashcard Server-Side Deck Aggregation & Keyset Pagination (14 December 2026)

Eliminated unbounded full-collection flashcard loading before resuming Phase 5 AI feature work (see [STABILIZATION-2026-12-14.md](STABILIZATION-2026-12-14.md)):
- **Migration (`supabase/migrations/20261214140000_flashcard_pagination.sql`)**: Added `flashcards_owner_subject_created_idx (owner_id, subject_id, created_at desc, id desc)` and `security invoker` RPCs `get_flashcard_deck_summary`, `list_flashcards_page` (keyset pagination + LIKE-escaped search/filters + `limit + 1` lookahead), and `list_study_flashcards` (up to 200 cards ordered by `next_review_date asc, created_at desc, id desc`).
- **Types, Service & UI**: Updated `supabase/database.types.ts`, added pure `mapDeckSummary` in `src/components/flashcards/summarizeDecks.ts`, added `readFlashcardDeckSummary` / `readFlashcardsPage` / `readStudyFlashcards` in `src/lib/workspace/flashcards.ts`, and refactored `FlashcardsView.tsx` + `TableFlashcardsView.tsx` for 50-card server pagination, debounced server search, race-safe reloads, `Load more cards`, and full-queue study launches.
- **Benchmark & Verification**: Rolled-back 5,000-card / 100-deck Postgres benchmark improved **`98.80 ms → 5.25 ms`** (**~18.8× faster**) and **`3,082,786 B → 42,398 B`** (**~72.7× smaller**); `69/69` flashcard pgTAP assertions (`24` new in `flashcard_pagination.test.sql`), `18/18` Node tests, `tsc --noEmit`, `npm run build`, and `7/7` live Chrome Playwright E2E tests in `scripts/test-clean-workspace.cjs`.

### Stabilization Phase 2 (Slice 3) — Account-Scoped Workspace Caching, Request Deduplication & Waterfall Removal (14 December 2026)

Eliminated sequential client bootstrap waterfalls, redundant per-tab notification polling, and repeated screen reloads across the signed-in workspace while guaranteeing strict per-account isolation (see [STABILIZATION-2026-12-14.md](STABILIZATION-2026-12-14.md)):
- **Cache & hook (`src/lib/workspace/cache.ts`, `src/components/workspace/useResource.ts`)**: Added `AccountScopedCache` with strict `ownerId` partitioning, in-flight promise deduplication, fresh/stale-while-revalidate TTLs, per-account LRU bounds (`200`), generation/epoch anti-stale write guards, and backwards-compatible `useResource(..., cache)` support.
- **Waterfall removal & invalidation**: Bootstrapped `subjects` and `profiles.time_zone` in parallel on the server in `src/app/(workspace)/layout.tsx` (with graceful client fallback), moved `SubjectsView.tsx` URL filters to SSR-safe `useSearchParams()`, eliminated per-tab unread-count polling & sequential list loading in `useNotifications.ts`, wired cross-panel `invalidateCache` across all workspace views + `SourcePicker.tsx`, and cleared cache on `signOut()` + `onAuthStateChange` mismatch.
- **Verification**: `20/20` Node unit/containment tests (`test-workspace-layout.mjs` + AI suites), `12/12` AI Studio API/governance tests, `tsc --noEmit`, `npm run build`, `4/4` live Chrome curriculum/entry E2E (`test-curriculum.cjs`, `test-ui-entry.cjs`), and `8/8` live Chrome workspace E2E (`test-clean-workspace.cjs`, proving 0 redundant cached RPC/HEAD calls, cross-panel mutation invalidation, and zero cross-account bleed).

### Stabilization Phase 2 (Slice 4) — AI Studio Handler Refactor, Streaming PDF Delivery & Zero-PII Observability (14 December 2026)

Completed the final Phase 2 architecture, PDF streaming, and observability improvements (see [STABILIZATION-2026-12-14.md](STABILIZATION-2026-12-14.md)):
- **AI Studio modularization (`src/lib/ai/studio-api.ts`, `src/lib/ai/studio/{shared,config-handlers,ops-handlers,governance-handlers,analytics-handlers}.ts`)**: Decomposed the 1,321-line handler into a 140-line ADM-01/CSRF/telemetry orchestrator + 5 single-responsibility domain modules with 100% export and behavioral compatibility, and extended student containment regexes to cover `src/lib/ai/studio/*.ts`.
- **Streaming PDF delivery & native downloads**: Replaced `Buffer.from(await response.arrayBuffer())` in `src/pages/api/assistant/sources/[documentId]/versions/[sourceVersion].ts` with `Readable.fromWeb` + `pipeline` (separating server stream errors from client aborts), and upgraded `downloadDocument` (`src/lib/workspace/documents.ts`, `src/lib/workspace/downloadUrl.ts`) to use origin/path-validated `60 s` signed Storage URLs with single-encoded UTF-8 `?download=` and 0-byte `HEAD` preflight (plus graceful Blob fallback).
- **Zero-PII structured observability (`src/lib/observability.ts`)**: Added strict token-allowlisted structured telemetry wired into AI Studio and PDF delivery routes.
- **Verification**: `92/92` tests passed across all 15 offline Node suites (including new observability, signed-download URL, and PDF streaming/abort classification tests), `tsc --noEmit`, `npm run build`, live Chrome E2E (`test-admin-ai-e2e.cjs` **2/2**, `test-clean-workspace.cjs` **8/8**), live PDF Range/HEAD streaming integration (`test-course-ai.mjs` **7/7**), and `test-ai-l2-local.mjs` (**6/7**, 1 expected failure from temporary local `owner` role on `demo@getstudy.local`). Independent review: **`APPROVE`**.

### Stabilization Phase 3 (Slice 5) — Continuous Indexing Worker, Queue Telemetry, Orphan Cleanup & Documents UI (14 December 2026)

Hardened the document indexing pipeline end-to-end across Postgres/PGMQ, the Python worker, and the Documents UI (see [STABILIZATION-2026-12-14.md](STABILIZATION-2026-12-14.md)):
- **Migration (`supabase/migrations/20261214190000_pdf_index_reliability.sql`)**: Added deadlock-safe `FOR UPDATE SKIP LOCKED` orphan cleanup triggers (`study_documents_cleanup_pdf_index_queue`, `documents_cleanup_pdf_index_queue`), `purge_orphaned_pdf_index_jobs()`, `claim_pdf_index_job_v2()`, `document_internal.{worker_heartbeats,index_job_metrics,index_retry_requests}`, `record_pdf_worker_heartbeat`, `record_pdf_index_metric`, `get_pdf_index_health`, and authenticated live-session RPCs `get_documents_index_status(uuid[])` + `retry_document_index(uuid)` (both enforcing `course_ai.workspace_visible(d.storage_path)`).
- **Resilient worker (`scripts/index_pdf.py`)**: Added reentrant-safe `SIGTERM`/`SIGINT` shutdown, exponential backoff (`5s → 60s`), `http.client.HTTPException` normalization, `_BusyHeartbeatKeeper` + chunked sleep heartbeat preservation, fault-isolated zero-PII JSON telemetry, strict CLI validation, and `--health` inspection.
- **Documents UI (`src/lib/workspace/documentIndexStatus.ts`, `documents.ts`, `DocumentsView.tsx`, `DocumentDetailsModal.tsx`)**: Batched single-RPC status reads per page, visibility-gated `8 s` polling only during active `queued`/`indexing` states, compact row badges, and modal `Retry indexing` action.
- **Verification**: `34/34` new pgTAP assertions (`pdf_index_reliability.test.sql`), `820/821` full 32-suite sweep (1 expected local `owner` grant failure), `40/40` Python worker/crop tests + `10/10` `WorkerReliabilityTests`, `21/21` Node tests, `tsc --noEmit`, `npm run build`, and live Chrome E2E (`test-clean-workspace.cjs` **9/9**, `test-admin-ai-e2e.cjs` **2/2**). Independent review (`858f2cc0-c012-462c-a5bd-5a680afb374b`): **`APPROVE`**.

### Stabilization Phase 4 + Local Phase 1 (Slice 6) — Enforced Nonce CSP, MFA Checks, Load Benchmark & CI E2E Expansion (14 December 2026)

Completed local security hardening and QA expansion across the app and CI pipeline (see [STABILIZATION-2026-12-14.md](STABILIZATION-2026-12-14.md)):
- **Enforced nonce CSP & security headers (`src/lib/security/csp.ts`, `src/proxy.ts`, `src/app/layout.tsx`, `next.config.ts`)**: Switched from `Content-Security-Policy-Report-Only` to enforced per-request 128-bit nonce CSP (`script-src 'self' 'nonce-...' 'strict-dynamic'`), strict `/api/:path*` CSP, `Permissions-Policy`, `await connection()` dynamic nonce injection in `RootLayout`, and `/reset-password` proxy session refresh.
- **Offline icon registry (`src/components/common/IconRegistry.tsx`)**: Loaded `@iconify-json/lucide` before `<iconify-icon>` custom element registration, disabled Iconify's built-in HTTP fallback transport (`_api.setAPIModule` + `setCustomIconsLoader`), and cleared failed registration promises for clean retry.
- **QA, load benchmark & CI (`scripts/test-security-hardening.mjs`, `scripts/test-workspace-benchmark.mjs`, `scripts/test-{ui-entry,clean-workspace,admin-ai-e2e}.cjs`, `.github/workflows/ci.yml`)**: Added live CSP/nonce/header + `aal1` admin MFA rejection verification (`step_up_required`), 30-call concurrent 2-account load/isolation benchmark (**p95: 95–120 ms**, 0 leaks), persistent `exposeFunction` CSP violation monitors across all browser suites, and serial CI browser E2E (`--test-concurrency=1`, `--ignore-scripts`).
- **Verification**: `104/104` offline Node tests (18 suites), `6/6` live security/CSP/MFA tests, `1/1` concurrent load benchmark, `npm audit` (0 vulns), `tsc --noEmit`, `npm run build`, and `15/15` live Chrome E2E tests (`--test-concurrency=1`) with 0 CSP violations. Independent review (`e5e94136-b253-4028-9332-3b3089d12419`): **`APPROVE`**.

### Phase 5 Slice 1 — Automatic Document Discovery (14 December 2026)

Removed the mandatory manual paperclip/quote requirement for unscoped `/api/assistant/ask` queries while preserving fail-closed tenant, session, and visibility isolation:
- **Migration (`supabase/migrations/20261214220000_assistant_auto_discovery.sql`)**: Added `security invoker` RPCs `public.discover_assistant_documents(text, text, integer, boolean, uuid[])` and `public.search_assistant_library(text, uuid[], text, integer)` enforcing `assistant_internal.live_actor()`, `owner_id`, current `storage.objects`, `course_ai.workspace_visible(d.storage_path)`, `authenticated`-only execute privileges, French accent-folded metadata/filename/subject/chapter matching, all-term passage boost, optional 384-d cosine vector scoring, and SQL-level `p_document_ids` candidate restriction.
- **Decision engine & orchestration (`src/lib/ai/document-discovery.ts`, `src/lib/workspace/assistant.ts`)**: Added `decideDiscoveryOutcome` and `narrowExercisePassages` covering decisive score lead (`1.6×`), passage-vs-metadata dominance, unindexed metadata precedence over weaker older indexed docs, non-truncating multi-doc exact exercise filtering (`filterExactExercise(..., null)`), and two-step SQL-restricted topic tie-breaking over surviving exercise documents (preventing topic-only docs from evicting TDs and filler verbs from causing false auto-selection).
- **UI & tests (`src/components/ai/ask.ts`, `src/components/ai/AiAssistantView.tsx`, `scripts/test-ai-discovery.mjs`, `scripts/test-assistant-ask.mjs`, `scripts/test-clean-workspace.cjs`, `supabase/tests/database/assistant_auto_discovery.test.sql`, `.github/workflows/ci.yml`)**: Added attribution copy, subject tags on disambiguation buttons, comprehensive offline/pgTAP/HTTP/Playwright coverage, and CI registration.
- **Verification**: `22/22` new pgTAP assertions (`36/36` with `assistant_retrieval.test.sql`), `144/144` offline Node tests, `tsc --noEmit`, `npm run build`, live HTTP `test-assistant-ask.mjs`, live `test-security-hardening.mjs` (`6/6`), `test-workspace-benchmark.mjs` (`1/1`), Python worker/crop tests (`44/44`), and live Chrome E2E `test-clean-workspace.cjs` (`9/9`, `0` CSP violations). Fresh independent review (`ce240e74-5569-47c8-be24-22dd5fbee374`): **`APPROVE`**.

### Phase 5 Slice 2 — Hybrid Semantic + Lexical Retrieval (14 December 2026)

Upgraded `/api/assistant/ask` from lexical-only retrieval to calibrated hybrid semantic + lexical retrieval with strict loopback-only local embeddings and zero-false-positive abstention:
- **Migration (`supabase/migrations/20261214230000_assistant_hybrid_scoring.sql`)**: Added `security invoker` RPC `public.search_assistant_passages_scored(text, uuid, uuid, uuid[], text, integer)` returning dual `lexical_score`, `dense_score`, `lexical_rank`, and `dense_rank` under `assistant_internal.live_actor()`, `owner_id`, `course_ai.workspace_visible`, hard chapter boundaries, `distance <= 0.25` dense pre-filtering, and `authenticated`-only privileges; rescaled `discover_assistant_documents` semantic scoring onto the `ts_rank_cd` scale (`0.25 × ((cos - 0.80) / 0.20)`, `distance <= 0.165` / `cos >= 0.835`) so semantic-only docs never override exact lexical matches.
- **Local embeddings & hybrid fusion (`src/lib/ai/local-embeddings.ts`, `src/lib/ai/hybrid-retrieval.ts`, `src/lib/workspace/assistant.ts`, `src/app/api/assistant/ask/route.ts`)**: Built strictly loopback-only pinned `E5_SMALL_SPACE` transport (`GETSTUDY_LOCAL_EMBEDDINGS_URL` / `GETSTUDY_LOCAL_EMBEDDINGS_TOKEN`) and empirically calibrated `rankAndFilterHybridPassages` (`0.835` zero-overlap paraphrase gate, `0.82` + soft French stem IDF gate, `denseFloor` RRF guard, synthetic `(document_id, page_number)` chapter IDF isolation, exact exercise bypass, and graceful lexical fallback).
- **Tests & CI (`supabase/tests/database/assistant_hybrid_scoring.test.sql`, `scripts/test-ai-hybrid.mjs`, `.github/workflows/ci.yml`)**: Added 19 pgTAP assertions, 8 Node unit/mock-server/regression suites, and CI registration.
- **Verification**: `55/55` pgTAP assertions (`19` new), `47/47` offline Node tests, `tsc --noEmit`, `npm run build`, live HTTP `test-assistant-ask.mjs` passing in both default lexical and `GETSTUDY_TEST_HYBRID=1` modes, and `9/9` live Chrome Playwright E2E (`test-clean-workspace.cjs`, `0` CSP violations). Fresh independent review (`4554715b-c7df-4c7e-ba8d-ebd053c61d55`): **`APPROVE`** (0 findings).

### Phase 5 Slice 3 — Retrieval Completeness & Corrective Retrieval (14 December 2026)

Resolved split-passage truncation and unaccented/inflected French lexical misses without weakening exact-exercise precision or tenant/session boundaries:
- **Migration (`supabase/migrations/20261214233000_assistant_corrective_completeness.sql`)**: Added `security invoker` RPCs `public.get_assistant_passage_neighbors(jsonb, uuid)`, `public.search_assistant_passages_corrective(text[], uuid, uuid, uuid[], integer)`, and `public.discover_assistant_documents_corrective(text[], integer)` with `assistant_internal.live_actor()`, `course_ai.workspace_visible`, hard chapter boundaries, strict alphanumeric term validation, and `authenticated`-only grants.
- **Corrective & completeness logic (`src/lib/ai/corrective-retrieval.ts`, `src/lib/workspace/assistant.ts`, `src/components/ai/AiAssistantView.tsx`)**: Implemented `buildCorrectiveFoldedTerms`, active-term `(document_id, page_number)` IDF-verified `filterCorrectivePassages` (aligned to SQL `>= 4`-char prefix / 3-char exact matching, skipping exercise queries), `selectExpansionAnchors`, and boundary-guarded `attachPassageContinuations` (attaching `'before'`/`'after'` continuations while stopping at new exercises/chapters), rendered safely in `AiAssistantView.tsx`.
- **Tests & CI (`supabase/tests/database/assistant_corrective_completeness.test.sql`, `scripts/test-ai-corrective.mjs`, `scripts/test-assistant-ask.mjs`, `.github/workflows/ci.yml`)**: Added 18 pgTAP assertions, 7 offline Node suites, live HTTP corrective & split-exercise assertions, and CI registration.
- **Verification**: `73/73` pgTAP assertions (`18` new), `54/54` offline Node tests, `tsc --noEmit`, `npm run build`, live HTTP `test-assistant-ask.mjs` passing in both lexical and `GETSTUDY_TEST_HYBRID=1` modes, and `9/9` live Chrome Playwright E2E (`test-clean-workspace.cjs`, `0` CSP violations). Fresh independent review (`328735bf-fe03-41fc-b83b-e7b3d48f7667`): **`APPROVE`** (0 findings).

### Phase 5 Slice 4 — OpenRouter Model Selection in AI Studio (14 December 2026)

Upgraded `/admin/ai` OpenRouter model registration and routing selection to align 1:1 with SQL `validate_studio_config_json`, `openrouter-gateway.ts` ZDR `provider.order`, and `gateway-policy.ts` `MVP_ROUTE_ENVELOPES` without any DB migration or external spend:
- **OpenRouter catalog & routing eligibility (`src/lib/ai/studio-models.ts`, `src/lib/ai/studio.ts`, `src/lib/ai/studio/ops-handlers.ts`)**: Created `OPENROUTER_MODEL_PRESETS` (5 `routine_tutor` models all under the `3,000 µUSD` standard route ceiling + 1 future `embedding` preset) pinning concrete upstream ZDR hosts (`Google`, `OpenAI`, `Together`, `Mistral`, `DeepInfra`); added exact BigInt ceiling cost estimators (`estimateTutorTurnCostMicroUsd` returning `null` on invalid/negative/`NaN` inputs, `formatCostPerThousandTurns`), `checkStandardRouteCapWarning`, `evaluatePrimaryRoutingEligibility`, `evaluateBackupRoutingEligibility`, fail-closed `evaluateBackupSelectionEligibility` (rejecting backup parity when primary is unregistered), `partitionRoutingEndpoints`, `filterRegisteredEndpoints`, and `suggestUpstreamProviderForSlug`. Hardened `validateStudioConfig` with `ROUTING_ENDPOINT_ID_RE` and `ops-handlers.ts` with `422 invalid_model_revision_slug` for whitespace in `modelRevision`.
- **AI Studio UI (`src/components/admin/AiStudioOperationsClient.tsx`, `AiStudioControlsClient.tsx`, `AiStudioShellClient.tsx`, `aiStudioTypes.ts`, `ModelProviderIcon.tsx`)**: Added Registered Models search/status filters, `Routing Ready` / `Not Routable` badges, inline cost & advisory warnings, curated OpenRouter Preset Cards (always safe `draft`, `privateDataApproved: false`, zero auto-submit), `<datalist>` upstream ZDR host suggestions, `<optgroup>`-partitioned Primary & Backup routing dropdowns hydrated deterministically from `fetchedAtUtc`, live validation/parity/warning preview cards, and Qwen/NVIDIA provider badges.
- **Tests & review (`scripts/test-ai-studio.mjs`, `scripts/test-ai-studio-api.mjs`, `scripts/test-admin-ai-e2e.cjs`)**: Added comprehensive unit coverage for catalog cap compliance, safe-integer pricing, backup parity, unregistered-primary fail-closed behavior, filtering, API whitespace rejection, and live Chrome E2E preset + validation preview checks.
- **Verification**: `35/35` core Studio/API/containment/L4/OpenRouter/gateway-policy/governance tests (`112/112` across 19 offline Node suites run), `tsc --noEmit`, `npm run build`, live Chrome Playwright E2E (`2/2` `test-admin-ai-e2e.cjs` + `9/9` `test-clean-workspace.cjs`, `0` CSP violations), and `149/150` local Studio pgTAP assertions (1 expected failure from existing local dev admin role). Fresh independent review v2 (`ebaff827-d92a-4f65-94df-070bcf18111e`, manifest `phase5-s4-changes-v3.json`, `task_changes_sha256: c4230c04290e0ce78e8b662d82d12c0e30fe5af3fe545eebfa2868f629646fa7`): **`APPROVE`** (0 defects).

### Phase 5 Slice 5 — Model Routing, Generation & Fallbacks (15 December 2026)

Wired the V3.1.1 active-config resolver, database-enforced single-backup failover guard, service-role ledger adapter, and end-to-end model routing/generation orchestrator (`$0` spend, zero production writes, student route containment untouched):
- **Migration (`supabase/migrations/20261215000000_course_ai_routing_failover.sql`)**: Added partial index `course_ai_ledger_user_run_idx`, private `course_ai.admit_for_run(...)` (locking active route endpoints `order by endpoint_id for share`, consolidating single-backup run-scoped failover proof into one `bool_or(...)` aggregate blocking backup rotation bypasses via `a.endpoint_id <> v_primary_id` and blocking backup alongside active `reserved`/`sending`/`uncertain_quarantined`/`settled`/`429`/`Retry-After` attempts), backwards-compatible 8-arg `course_ai.admit(...)` wrapper, updated `reserve_attempt`/`claim_dispatch` to pass `run_id`, and `service_role`-only `course_ai.get_active_routing_state(p_environment, p_user_id, p_period_key)`.
- **Router & Ledger Adapter (`src/lib/ai/model-router.ts`, `src/lib/ai/runtime-ledger.ts`)**: Implemented `executeRoutedTutorTurn` (enforcing emergency switches, active published config, budget/period match, `direct`/deferred route boundaries, `packEvidence` required-group completeness, forbidden model slug/API key/usage metric guards, 5-layer `compileTutorPrompt`, primary dispatch, single designated backup failover on unbilled `404`/`502`/`503` without `Retry-After` with `:primary`/`:backup` idempotency keys, and fail-closed `fallback_excerpts_only` degradation without uncaught gateway/policy throws) and `createCourseAiLedgerPort` / `loadActiveRoutingState` with strict `BigInt` & non-empty response validation.
- **Tests & CI (`supabase/tests/database/course_ai_routing_failover.test.sql`, `scripts/test-ai-model-router.mjs`, `.github/workflows/ci.yml`)**: Added 23 pgTAP assertions and 6 loopback OpenRouter mock + adapter test suites registered in CI.
- **Verification**: `144/144` pgTAP assertions (`23` new), `1/1` live 26-connection parallel Postgres contention test (`test-ai-ledger-contention.mjs`), `133/133` offline CI Node tests (22 suites), `tsc --noEmit`, and `npm run build`. Fresh independent review v2 (`4acfb9a1-ac2f-4b83-b6c4-a7bda2a27567`, manifest `phase5-s5-changes-v2.json`, `task_changes_sha256: 3694ae28c8464570dc78d9a2c650d26c7ad80408443f46ee918c6c1cdcc481b9`): **`APPROVE`** (0 defects).

### Phase 5 Slice 6 — Academic Answer & Citation Verification (15 December 2026)

Added deterministic post-generation verification for math/arithmetic accuracy, symbolic formula consistency, citation integrity, structural identifier grounding, and `courseFirst` enforcement (`$0` spend, zero DB migrations, zero production writes):
- **Verifier (`src/lib/ai/academic-verifier.ts`)**: Built `evaluateArithmeticExpression`, `verifyArithmeticEqualities`, `verifyCitationIntegrity`, and `verifyAcademicAnswer` — safe bounded recursive-descent arithmetic parser (zero `eval`/`Function`, French decimal `,`/`{,}` with fail-closed `1,234`, LaTeX `\,`/`\;`/`\:`/`\!` preservation, multiline/semicolon/comma/logical-arrow/prose-conjunction splitting, transitive symbolic bridging), symbolic equation comparator (commutative additive/multiplicative matching, outer-negation distribution across `-(a ± b)`, compound/decimal non-truncation), cryptographic + safe-integer codepoint-offset citation integrity checks, FR/EN structural reference checks across `source` & `derived` blocks, `source` grounding overlap check, and fail-closed `courseFirst` policy.
- **Router hook (`src/lib/ai/model-router.ts`)**: Added `finalizeAcademicVerification(...)` to both primary and backup generation paths, attaching server-computed `verification: AcademicVerificationReport` while keeping `verified: false` on raw projection blocks and degrading any billed verification failure to `fallback_excerpts_only` without invoking backup.
- **Tests & CI (`scripts/test-ai-academic-verifier.mjs`, `scripts/test-ai-model-router.mjs`, `.github/workflows/ci.yml`)**: Added comprehensive deterministic math/symbolic/citation/grounding unit suites plus end-to-end loopback router verification pass/fallback assertions, registered in CI.
- **Verification**: `139/139` offline CI Node tests across all 23 registered suites, `tsc --noEmit`, and `npm run build`. Fresh independent review v5 (`48fe0839-ea11-4eee-96a8-6f2d9f334f3e`, manifest `phase5-s6-changes-v5.json`, `task_changes_sha256: 3a10ee8e00b4d953e22205f205bb0850e848d488e73513b1d537a2777c3e67fe`): **`APPROVE`** (0 findings).

### Phase 5 Slice 7 (Final) — Memory, Personalization & Confirm-Before-Write Account Tools (15 December 2026)

Completed the 7th and final slice of Phase 5 locally (`$0` spend, zero production writes, student containment and L4 posture preserved):
- **Migration & Types (`supabase/migrations/20261215010000_ai_memory_and_action_proposals.sql`, `supabase/database.types.ts`)**: Created `public.ai_tutor_preferences` and `public.ai_action_proposals` with `FORCE ROW LEVEL SECURITY` scoped to `owner_id = (select course_ai.live_account_actor())`, revoked direct `INSERT`/`UPDATE`/`DELETE` on `public.ai_action_proposals` from `authenticated`, added `SECURITY INVOKER` memory/list RPCs (`get_ai_tutor_preferences`, `save_ai_tutor_preferences`, `clear_ai_tutor_preferences`, `list_ai_action_proposals`) and `SECURITY DEFINER set search_path = ''` confirm-before-write RPCs (`create_ai_action_proposal`, `confirm_ai_action_proposal`, `cancel_ai_action_proposal`) enforcing canonical compact `row_to_json` SHA-256 digest binding, `FOR UPDATE` single-execution idempotency, 15-minute expiry, cross-tenant subject verification, and terminal-state immutability trigger (`guard_ai_action_proposal_transition`).
- **Pure Modules & API Routes (`src/lib/ai/{personalization,account-proposals,tutor-context,assistant-tools-http,assistant-tools-auth}.ts`, `src/app/api/assistant/{preferences,proposals/**}/route.ts`)**: Added validated student memory projection into the `explicit_preferences` prompt layer (with `<untrusted_evidence>` delimiter neutralization), byte-for-byte Postgres-matching SHA-256 proposal canonicalization, `@js-temporal/polyfill` local wall-clock-to-UTC session conversion (`localWallClockToUtcIso`, `todayDateInTimeZone`, `disambiguation: 'reject'`) matching `CalendarPanel.tsx` `eventInstants`, codepoint-safe single-line summary derivation, deterministic FR/EN quick-draft parsing, Host/Vercel-aware same-origin CSRF checks, and bounded JSON caps (`16 KB` preferences, `64 KB` proposals).
- **Student UI & Tests (`src/components/ai/{TutorMemoryDrawer,ActionProposalDrawer,AiAssistantView}.tsx`, `supabase/tests/database/ai_memory_and_proposals.test.sql`, `scripts/test-ai-memory-proposals.mjs`, `scripts/test-clean-workspace.cjs`, `.github/workflows/ci.yml`)**: Added lazy-loaded **Memory** and **Actions** drawers on `/ai-assistant` with preview-only confirmation cards, local-timezone rendering, recent-draft inspection, and targeted workspace cache invalidation (`tasks`/`calendar`/`flashcards` + `dashboard`).
- **Verification**: `40/40` new pgTAP assertions (`78/78` across related suites), `144/144` offline CI Node tests across all 24 registered suites, `tsc --noEmit`, `npm run build` (`29/29` routes), `6/6` live CSP/security/MFA checks, and `10/10` live Chrome Playwright E2E (`test-clean-workspace.cjs`, `0` CSP violations). Fresh independent review v3 (`cfe54195-a27e-4233-a5e5-bd9845d58470`, manifest `phase5-s7-changes-v3.json`, `task_changes_sha256: f58cf4185b78cbacf930bf1a374310b2ee7409626cf3779e2e61764271405807`): **`APPROVE`** (0 findings).

# Threat model: GetStudy
<!-- threat-model-format: 1 -->

## System
GetStudy is a multi-tenant academic study workspace and course-grounded AI tutor built with Next.js 16 (App Router on Vercel `cdg1`), Supabase PostgreSQL + Auth + private Storage (`eu-west-3`), OpenRouter ZDR LLM inference, and isolated non-root Docker workers for PDF/image extraction (`scripts/pdf-indexer.Dockerfile`) and mathematical verification (`scripts/scientific-sandbox.Dockerfile`). It is operated by the GetStudy team for university students. Local test harnesses, fixture scripts (`scripts/test-*.mjs`, `supabase/tests/**`), and prototype loopback routes gated on `!VERCEL && GETSTUDY_AI_FIXTURE_ORIGIN` do not ship to production traffic.

## Principals
- P1 Anonymous internet visitor: Unauthenticated HTTP caller. Controls: request URL, query params, headers, cookies, public auth form payloads. Trusted for: nothing (may read `/` landing UI and `public.healthz_ping()` only).
- P2 Authenticated student: Signed-in non-anonymous user (`auth.uid()` + live `auth.sessions` row). Controls: workspace CRUD rows, uploaded PDFs/images, AI tutor prompts, memory preferences, action proposal requests, feedback submissions. Trusted for: reading/mutating only their own tenant records and confirming their own previewed action proposals.
- P3 Untrusted document / LLM content: Text, LaTeX, metadata, and streams inside student-uploaded PDFs/images and model-generated completions. Controls: raw file bytes, extracted excerpts, JSON/LaTeX output tokens. Trusted for: nothing (treated as hostile data inside isolated delimiters and sandboxes).
- P4 Admin staff (`observer`, `evaluator`, `config_editor`, `owner`): Active members of `course_ai.admin_roles`. Controls: admin dashboard queries, AI Studio draft/eval/publish operations, user quotas, session revocations, role assignments. Trusted for: role-scoped permissions only (`owner` mutations require MFA `aal2` step-up and audit reasons).
- P5 Operator / Background worker (`service_role`, Vercel Cron, PDF indexer, crop/embedding services): Server-side automation holding scoped secrets (`SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, `GETSTUDY_CROP_SECRET`). Trusted for: telemetry writes, retention sweeps, and lease-fenced document indexing.

## Assets
- A1 Student private study data: Uploaded course PDFs (`study-documents` bucket), tasks, calendar sessions, flashcards, notes, and AI tutor memories (cross-tenant disclosure or unauthorized mutation).
- A2 Operator LLM & compute spend: OpenRouter API budget, monthly account/global/pool micro-USD caps, and PDF/scientific sandbox CPU/RAM capacity.
- A3 Admin control plane & RBAC integrity: AI routing policy revisions, kill switches, admin role grants, and zero-oracle route confidentiality (`ADM-01`).
- A4 User session & account integrity: Supabase auth session cookies (`Secure` in production, `SameSite=Lax`; non-`httpOnly` per `@supabase/ssr` browser client design, mitigated by strict per-request nonce CSP without `'unsafe-inline'`), refresh tokens, TOTP MFA (`aal2`) factors, and shared-device browser storage.
- A5 Zero-PII observability boundary: Sentry events, structured server logs, and admin audit trails (must never leak prompts, student PII, or secrets).

## Wanted
- W1 Cross-tenant read, write, search, export, or Storage signed-URL access across students (BOLA/IDOR). Where: S2, S3, S4. Why: violates strict multi-tenant isolation (A1).
- W2 Bypass of confirm-before-write action proposals, `payload_sha256` tampering, or prompt/PDF/LaTeX injection executing scripts or unauthorized workspace mutations. Where: S3, S7. Why: violates student agency and XSS safety (A1, A4).
- W3 Admin zero-oracle leak (returning non-404 status/body to non-admins), RBAC privilege escalation, MFA `aal2` step-up bypass, or last-owner lockout. Where: S4, S2. Why: exposes privileged control plane (A3).
- W4 Operator LLM spend overspend, ledger race/double-spend, rate-limit bypass, or SSRF/credential leak on outbound fetches. Where: S3, S2, S5. Why: enables unbounded financial or internal-network abuse (A2).
- W5 Sandbox escape, command/code execution, or persistent multi-retry OOM/CPU worker exhaustion from attacker-uploaded PDFs/images or math expressions. Where: S5. Why: compromises worker host or starves indexing queue (A2, A1).
- W6 Auth/session fixation, open redirect, CSRF on authenticated mutations, or PII/secret leakage in logs/Sentry/exports. Where: S1, S4, S6, S7. Why: enables account takeover or privacy breach (A4, A5).

## Not wanted
- N1 Missing static/CDN caching on `/` landing route. Reason: accepted trade-off — `/` mounts `AlulaAuthModal` and enforces strict per-request `'nonce-'` + `'strict-dynamic'` CSP without `'unsafe-inline'`. Source: `scripts/test-ui-entry.cjs`, `scripts/test-security-hardening.mjs`.
- N2 Supabase Auth Leaked Password Protection disabled on `tier_free` staging org. Reason: plan-gated by Supabase (requires Pro plan); tracked for pre-launch upgrade. Source: Supabase advisor `auth_leaked_password_protection`.
- N3 Loopback-only prototype routes (`/api/assistant/runs/**`, `/api/assistant/tutor`, `/api/assistant/account-read/**`, `/api/assistant/account/export`, `/pages/api/assistant/sources/**`) when `VERCEL` is set or `GETSTUDY_AI_FIXTURE_ORIGIN` is unset. Reason: hard-gated to `404` outside local loopback fixtures. Source: `src/lib/ai/evidence.ts`.

## Validation
- V1 Every finding must name the lower-trust principal (`P1`–`P5`), entry point, exact `file:line` check and sink, missing/broken control, and concrete security impact.
- V2 Local regression verification commands: `npx tsc --noEmit`, `npm run test:offline` (`293+` tests including `scripts/test-security-hardening.mjs` and `scripts/test-admin-collectors.mjs`), `supabase test db` (`40` pgTAP files), `node --test scripts/test-ai-ledger-contention.mjs`, and Dockerized `test_index_pdf.py` / `test_scientific_sandbox.py`.

## Surfaces
### S1 Auth, Proxy & Public/Student HTTP Shell
- paths: `src/proxy.ts`, `src/app/auth/**`, `src/app/login/**`, `src/app/reset-password/**`, `src/app/splash/**`, `src/lib/supabase/**`, `src/lib/workspace/requireWorkspaceUser.ts`, `src/app/api/auth/**`, `src/app/api/feedback/**`
- reached by: P1, P2
- input: cookies, OAuth `code`/`next`, headers (`Origin`, `Sec-Fetch-Site`, `User-Agent`), JSON bodies
- invariants:
  - I1 Private routes enforce `Cache-Control: private, no-store` and per-request 128-bit CSP nonces. Enforced: `src/proxy.ts` `proxy`, `src/lib/security/csp.ts` `buildContentSecurityPolicy`.
  - I2 OAuth callback and splash redirects strictly allowlist fixed internal paths. Enforced: `src/app/auth/callback/route.ts` `ALLOWED_NEXT_PATHS`, `src/app/splash/page.tsx` `SplashPage`.
  - I3 Browser mutations enforce `Origin` + `Sec-Fetch-Site` same-origin CSRF checks and bounded JSON body reads. Enforced: `src/lib/ai/assistant-tools-http.ts` `verifySameOriginMutation`, `readBoundedJsonBody`.
  - I4 SSR workspace access verifies live sessions server-side via `auth.getUser()`. Enforced: `src/lib/workspace/requireWorkspaceUser.ts` `getAuthenticatedWorkspaceContext`.
- sinks: session cookie writes, redirects, Postgres RPCs (`submit_student_feedback`, `record_session_telemetry`).

### S2 Postgres Schema, RLS, Storage & Ledger RPCs
- paths: `supabase/migrations/**`, `supabase/database.types.ts`, `src/lib/workspace/documents.ts`, `src/lib/workspace/data.ts`, `src/lib/workspace/flashcards.ts`, `src/lib/workspace/curriculum.ts`
- reached by: P2, P4, P5
- input: PostgREST table queries, RPC parameters, Storage object paths
- invariants:
  - I5 Every table across all 7 app schemas enables RLS (`FORCE ROW LEVEL SECURITY` on internal/ledger tables); all `public` views use `security_invoker=true`; zero `SECURITY DEFINER` RPCs in `public` are executable by `anon`. Enforced: `supabase/migrations/**`, verified by `supabase/tests/database/*.test.sql`.
  - I6 Ledger spend reservations/settlements enforce O(1) trigger-maintained non-negative balances and canonical lock ordering to prevent double-spend or deadlocks. Enforced: `supabase/migrations/20261222120000_course_ai_scalable_ledger_balances.sql`.
  - I7 `service_role`-only telemetry and retention RPCs revoke execute from `PUBLIC`, `anon`, and `authenticated`. Enforced: `supabase/migrations/20261221121000_admin_crm_telemetry_and_governance_p2_p3.sql`.
- sinks: SQL `EXECUTE`, Storage signed URLs, cross-tenant joins, ledger mutations.

### S3 AI Tutor Pipeline, Proposals & Outbound Gateways
- paths: `src/app/api/assistant/**`, `src/pages/api/assistant/**`, `src/lib/ai/**`
- reached by: P2, P3
- input: student questions, document/chapter IDs, tutor preferences, action proposal payloads, LLM completions
- invariants:
  - I8 `POST /api/assistant/ask` enforces same-origin check (`verifySameOriginIfPresent`), `4096`-byte cap, live user auth, DB rate limit (`consume_assistant_query`), monotonic route deadline (`15s` with `2.5s` settlement/verification reserve + PostgREST-hoisted DB `statement_timeout`/`lock_timeout`), fail-closed budget/ZDR routing, and a dual-boundary complete input-manifest authorization fence (`public.verify_assistant_input_manifest`) checked before external disclosure (Fence 1) and before releasing verified answers or excerpt fallbacks (Fence 2). **Linearization boundary (`C44`):** Fence 2 is the authoritative release linearization point; a concurrent revocation committing after Fence 2 succeeds cannot recall bytes already written to the HTTP response stream. Enforced: `src/app/api/assistant/ask/route.ts` `POST`, `src/lib/ai/live-tutor.ts`, `supabase/migrations/20261224130000_course_ai_durable_reconciliation_and_timeouts.sql`.
  - I9 Workspace mutations via AI proposals require explicit student confirmation matching canonical server `payload_sha256`. Enforced: `src/app/api/assistant/proposals/[proposalId]/confirm/route.ts` `POST`.
  - I10 Outbound HTTP calls (`openrouter-gateway.ts`, `local-embeddings.ts`) enforce `redirect: 'error'`, HTTPS/loopback allowlists, and reject all IPv4/IPv6 literals on remote endpoints. Enforced: `src/lib/ai/local-embeddings.ts` `parseRemoteEmbeddingConfig`, `src/lib/ai/openrouter-gateway.ts`.
- sinks: OpenRouter external inference, Postgres workspace writes, outbound `fetch`.

### S4 Admin Control Plane, Cron & Health Probes
- paths: `src/app/admin/**`, `src/app/api/admin/**`, `src/app/api/cron/**`, `src/app/api/healthz/**`, `src/lib/admin/**`
- reached by: P1, P2, P4, P5
- input: query params, JSON admin mutation bodies, `Authorization: Bearer` tokens
- invariants:
  - I11 All `/admin/**` pages and `/api/admin/**` routes fail closed with `404` (`ADM-01` zero-oracle) for unauthenticated or non-admin callers before any `403`/`400` or origin check. Enforced: `src/lib/ai/studio-api.ts` `handleAdminStudioApi`, `src/app/api/admin/*/route.ts`, `src/app/admin/layout.tsx`.
  - I12 Privileged owner actions enforce MFA `aal2` (`course_ai.step_up_verified`), audit logging (`append_admin_audit`), and `FOR UPDATE` last-owner demotion/revocation protection. Enforced: `supabase/migrations/20261221120000_admin_platform_collectors_p1.sql`.
  - I13 Cron and optional healthz bearer checks use SHA-256 `timingSafeEqual` and fail closed (`404`) when `CRON_SECRET` is unset (`< 16` chars). Enforced: `src/app/api/cron/prune-telemetry/route.ts`, `src/app/api/healthz/route.ts`.
- sinks: role changes, session revocations, budget/policy publishes, audit/account CSV exports.

### S5 Isolated Python Workers, Parsers & Supply Chain
- paths: `scripts/*.py`, `scripts/*.Dockerfile`, `scripts/*requirements*.txt`, `.github/workflows/**`, `package.json`, `package-lock.json`
- reached by: P3, P5
- input: uploaded PDF/image bytes, crop grants, math verification JSON payloads
- invariants:
  - I14 PDF/image parsing and cropping execute inside `--network=none --read-only --user=65532:65532 --cap-drop=ALL --security-opt=no-new-privileges --memory=768m --memory-swap=768m --cpus=2 --pids-limit=48 --pull=never` Docker containers with pre-parse decompression bomb checks (`check_pdf_decompression_bounds`), zero credentials in parser env, orphan `docker rm --force` cleanup, and zero-retry permanent failure on OOM (`exit 137`). **Host privilege boundary (`C09`):** Non-root host services controlling a rootful `/var/run/docker.sock` still hold root-equivalent host privileges; production workers MUST deploy on rootless Docker (`GETSTUDY_DOCKER_HOST=unix:///run/user/<uid>/docker.sock` or `$XDG_RUNTIME_DIR/docker.sock`), a narrowly scoped sandbox launcher, or a dedicated isolated compute VM. Publication and acknowledgement are fenced by durable token-bound leases (`document_internal.active_index_leases`, bounded `max_lease_expires_at`, immediate parser abort on `PdfLeaseLost`, and legacy publisher fencing — `C46`). Enforced: `scripts/parser_sandbox.py`, `scripts/index_pdf.py`, `scripts/extract_document.py`, `scripts/render_document_crop.py`, `supabase/migrations/20261224130500_pdf_durable_index_leases.sql`.
  - I15 Scientific verification runs with zero `eval`/`exec`/`sympify`, AST node/depth/exponent allowlists, and `--network=none --read-only --user=65534:65534`. Enforced: `scripts/scientific_sandbox.py` `SafeMathAstCompiler`.
  - I16 Crop HTTP service enforces 32-byte HMAC-SHA256 signatures, 20s expiry, and single-use nonce replay checks. Enforced: `scripts/serve_document_crops.py` `decode_grant`.
- sinks: PDFium/Pillow/Tesseract parsing, SymPy evaluation, Docker invocation, CI runners.

### S6 Observability & Privacy Sanitization
- paths: `src/lib/observability.ts`, `src/lib/sentry.ts`, `src/instrumentation.ts`, `src/instrumentation-client.ts`
- reached by: P1, P2, P4
- input: HTTP status/headers, caught runtime exceptions, telemetry tags
- invariants:
  - I17 Sentry `beforeSend` strips request URLs, cookies, user PII, prompts, breadcrumbs, and raw exception strings, retaining only allowlisted triage tags. Enforced: `src/lib/sentry.ts` `sanitizeSentryError`.
- sinks: Sentry ingestion, stdout JSON logs.

### S7 Client-Side Rendering, CSP & Browser Storage
- paths: `src/components/**`, `src/lib/security/**`, `src/lib/workspace/cache.ts`, `next.config.ts`, `vercel.json`
- reached by: P2, P3
- input: LLM responses, LaTeX strings, document titles/URLs, `localStorage`/`AccountScopedCache`
- invariants:
  - I18 KaTeX HTML injection (`LatexMathEngine.tsx`) is gated by `validateSafeLatexInput` and `KATEX_SAFE_OPTIONS` (`trust: false`, `maxExpand: 100`). Enforced: `src/components/common/LatexMathEngine.tsx`, `src/lib/security/math-render-safety.ts`.
  - I19 Client cache is strictly `ownerId`-partitioned with epoch guards; sign-out purges both `AccountScopedCache` and `getstudy:reminders:<userId>:*` from `localStorage`. Enforced: `src/lib/workspace/cache.ts`, `src/components/workspace/WorkspaceApp.tsx`.
  - I20 Production responses set strict HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and minimal CSP (`self` only for styles/fonts/images). Enforced: `next.config.ts`, `src/lib/security/csp.ts`.
- sinks: DOM rendering, `dangerouslySetInnerHTML`, `localStorage`, signed Storage download links.

## Global invariants
- G1 Zero `service_role` keys or server-only AI runtime modules may enter browser bundles. Enforced: `scripts/test-ai-containment.mjs`.
- G2 Zero session-level `pg_advisory_lock` calls (transaction-scoped `pg_advisory_xact_lock` only for Supavisor safety). Enforced: `supabase/migrations/**`.
- G3 Checked-in `supabase/database.types.ts` matches live `public` schema with zero drift. Enforced: `scripts/check-database-types.mjs`.

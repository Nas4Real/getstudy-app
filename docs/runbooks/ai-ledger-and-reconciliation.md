# Runbook: AI Ledger Uncertain Attempts or Reconciliation Backlog

**Alert symptoms (page / ticket):**
- **Missed successful reconciliation:** No `ai.reconcile.runs{outcome="ok"}` metric recorded for > 45 minutes (Hobby 15-minute schedule + 15-minute jitter + 15-minute grace) — or > 15 minutes when the optional 5-minute companion timer is active.
  - **CRITICAL:** Never alert only on unfiltered `ai.reconcile.runs`, because failed (`unavailable`/`error`), lock-contended (`skipped_busy`), and truncated (`has_more`) invocations also increment `ai.reconcile.runs`. Always filter by `outcome="ok"` for liveness and alert separately on sustained `outcome="has_more"`, `outcome="skipped_busy"`, or `outcome="error"`.
- Any `uncertain_quarantined` attempts older than 15 minutes (`course_ai.ledger_attempts` / `ai.reconcile.backlog_age_sec >= 900`).
- Global or account budget hold utilization approaching cap with zero active `sending` requests.

**Important accounting invariant (`provider_uncertain`):**
- Sweeping stale `sending` rows (`quarantine_reason='stale_sweep'`) transitions abandoned attempts to `uncertain_quarantined` so they stop blocking active sends, **without** automatically releasing or zeroing genuinely uncertain upstream provider charges.
- Never manually delete or zero out `uncertain_quarantined` attempts without verifying authoritative OpenRouter usage/billing receipts first; preserve budget holds until liability is resolved.

**First checks:**
1. Inspect stale `sending` and `uncertain_quarantined` attempts (read-only):
   ```sql
   SELECT dispatch_state, count(*), min(created_at) AS oldest
   FROM course_ai.ledger_attempts
   WHERE dispatch_state IN ('reserved', 'sending', 'uncertain_quarantined')
   GROUP BY dispatch_state;
   ```
2. Check `/admin/ai/reconciliation` (requires AAL2 admin session) for attempts with recorded `receipt_id` that can be reconciled against authoritative OpenRouter usage receipts.
3. Verify whether `course_ai.ledger_attempts` settlement RPCs are encountering lock waits on `(7151221, 1)` or sweep lock `(7151221, 2)` via `pg_stat_activity`.

**Automated Reconciliation Runner (`/api/ops/reconcile-ai-ledger`):**
- Exports **both** `GET` and `POST` (`src/app/api/ops/reconcile-ai-ledger/route.ts`), delegating bounded batch execution to `src/lib/ai/reconcile-runner.ts` (`MAX_BATCHES_PER_INVOCATION = 10`, `WALL_BUDGET_MS = 45_000` monotonic via `performance.now()`).
- Protected by constant-time `CRON_SECRET` Bearer check (fails closed `404` when unset `< 16` chars or mismatched; `Cache-Control: private, no-store`).
- **Vercel Hobby (Free Plan) — Active Static Schedule (`vercel.json` `schedules`):**
  - Configured under modern `schedules` (legacy `crons` removed to prevent double-firing):
    - `reconcile-ai-ledger`: `*/15 * * * *`, `jitter: 15`, `requestMethod: "GET"` (`2,976` runs / 31-day month).
    - `prune-telemetry`: `0 3 * * *`, `jitter: 15`, `requestMethod: "GET"` (`31` runs / 31-day month).
    - **Monthly Hobby budget:** `3,007 / 5,000` (~60%) included team schedule runs on a 31-day month (~1,993 runs headroom before manual runs or additional schedules).
  - **Delivery & timing caveats:**
    - `*/15 * * * *` + `jitter: 15` yields a **nominal** ~30-minute sweep window (`T_eligibility (45s) + T_scheduler_wait (~15-30m)`), **not** a hard maximum: failed HTTP `path` schedule deliveries on Vercel Schedules are **not** automatically retried.
    - Vercel Hobby is intended for personal/non-commercial projects; reassess plan tier before commercial launch.
- **Optional 5-Minute Companion Timer (External Worker Host / systemd / Pro upgrade):**
  - If tighter ~5-minute sweep recovery is desired before upgrading off Hobby, run a 5-minute systemd timer on the off-Vercel worker host invoking `POST /api/ops/reconcile-ai-ledger` with `Authorization: Bearer $CRON_SECRET`.
  - Overlap is safe: concurrent invocations serialize on transaction-scoped advisory lock `(7151221, 2)` inside `course_ai_sweep_stale_ledger_attempts`, returning `skippedBusy: true` (`outcome: "skipped_busy"`) with zero double-release.
- **SSO-Protected Preview / Staging Deployments (DO NOT disable Deployment Protection):** pass Vercel's Protection Bypass for Automation header alongside `CRON_SECRET`:
  ```bash
  curl -fS -X POST \
    -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" \
    -H "Authorization: Bearer $CRON_SECRET" \
    "https://<staging-preview-host>/api/ops/reconcile-ai-ledger"
  ```
  For manual operator verification from a logged-in CLI, use `vc curl https://<staging-preview-host>/api/ops/reconcile-ai-ledger -X POST -H "Authorization: Bearer $CRON_SECRET"`.
- **Metrics emitted:**
  - `ai.reconcile.runs` with `outcome="ok" | "skipped_busy" | "has_more" | "unavailable" | "error"`
  - `ai.reconcile.duration_ms` with `outcome="ok" | "skipped_busy" | "has_more"`
  - `ai.reconcile.swept` (`mode=released_reserved|quarantined_sending`)
  - `ai.reconcile.backlog_age_sec`

**Escalate to:** AI Billing & Platform owner (`#getstudy-oncall`).

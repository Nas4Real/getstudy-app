# Runbook: AI Ledger Uncertain Attempts or Reconciliation Backlog

**Alert symptoms (page / ticket):**
- Any `uncertain_quarantined` attempts older than 15 minutes (`course_ai.ledger_attempts`).
- Global or account budget hold utilization approaching cap with zero active `sending` requests.

**First checks:**
1. Inspect stale `sending` and `uncertain_quarantined` attempts (read-only):
   ```sql
   SELECT dispatch_state, count(*), min(created_at) AS oldest
   FROM course_ai.ledger_attempts
   WHERE dispatch_state IN ('reserved', 'sending', 'uncertain_quarantined')
   GROUP BY dispatch_state;
   ```
2. Check `/admin/ai/reconciliation` (requires AAL2 admin session) for attempts with recorded `receipt_id` that can be reconciled against authoritative OpenRouter usage receipts.
3. Verify whether `course_ai.ledger_attempts` settlement RPCs are encountering lock waits on `(7151221, 1)` via `pg_stat_activity`.
4. Never manually delete or zero out unresolved attempts without verifying upstream OpenRouter billing state; preserve budget holds until liability is resolved.

**Automated Reconciliation Runner (`/api/ops/reconcile-ai-ledger`):**
- Exports **both** `GET` and `POST` (`src/app/api/ops/reconcile-ai-ledger/route.ts`).
- Protected by constant-time `CRON_SECRET` Bearer check (fails closed `404` when unset `< 16` chars or mismatched).
- Target cadence: **every 5 minutes** (`T_recovery = T_eligibility (45s) + T_scheduler_wait (<=300s) + T_processing`).
  - **Vercel Pro / Enterprise:** add `{ "path": "/api/ops/reconcile-ai-ledger", "schedule": "*/5 * * * *" }` to `vercel.json` once Pro plan is verified (Vercel Cron sends `GET`).
  - **External VPS / systemd 5-minute scheduler:** invoke `POST /api/ops/reconcile-ai-ledger` with `Authorization: Bearer $CRON_SECRET`.
  - **SSO-Protected Preview / Staging Deployments (DO NOT disable Deployment Protection):** pass Vercel's Protection Bypass for Automation header alongside `CRON_SECRET`:
    ```bash
    curl -fS -X POST \
      -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" \
      -H "Authorization: Bearer $CRON_SECRET" \
      "https://<staging-preview-host>/api/ops/reconcile-ai-ledger"
    ```
    For manual operator verification from a logged-in CLI, use `vc curl https://<staging-preview-host>/api/ops/reconcile-ai-ledger -X POST -H "Authorization: Bearer $CRON_SECRET"`.
- Metrics emitted: `ai.reconcile.runs`, `ai.reconcile.duration_ms`, `ai.reconcile.swept` (`mode=released_reserved|quarantined_sending`), `ai.reconcile.backlog_age_sec`.

**Escalate to:** AI Billing & Platform owner (`#getstudy-oncall`).

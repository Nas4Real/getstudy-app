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

**Escalate to:** AI Billing & Platform owner (`#getstudy-oncall`).

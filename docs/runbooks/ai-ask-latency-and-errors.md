# Runbook: High Latency or Error Rate on `/api/assistant/ask`

**Alert symptoms (page):**
- `/api/assistant/ask` 5xx rate `> 1%` for 5 minutes (`ai.ask.requests` grouped by `status_class=5xx`).
- `/api/assistant/ask` p95 duration `> 8s` or p99 `> 14s` (`ai.ask.duration_ms`).

**First checks (in order):**
1. Query low-cardinality Vercel metrics to isolate which hop regressed:
   ```bash
   vc metrics ai.ask.duration_ms --aggregation p95 --group-by mode --since 1h
   vc metrics ai.ask.stage_duration_ms --aggregation p95 --group-by stage --since 1h
   vc metrics ai.ask.lexical_fallback --aggregation sum --group-by fallback_reason --since 1h
   ```
2. Search structured logs by `scope="assistant.ask"` and inspect `stages` (`authMs`, `rateLimitMs`, `prefsMs`, `embedMs`, `retrievalMs`, `routingStateMs`, `reserveMs`, `claimMs`, `providerGenMs`, `settleMs`, `verifyMs`) and `correlationId`.
3. If `embedMs` spikes or `fallback_reason="timeout"` / `"unavailable"` rises, inspect the embedding service queue/health (`GET /health`). Retrieval automatically degrades to lexical mode; verify lexical quality is intact.
4. If `reserveMs` or `claimMs` spikes, inspect Postgres lock contention on advisory lock `(7151221, 1)` via `pg_locks` and `pg_stat_activity`.
5. If `providerGenMs` or `outcome="timeout"` spikes, check OpenRouter upstream status and verify the emergency kill switch (`course_ai.emergency_controls`) if spend or errors are spiking.

**Escalate to:** Backend / AI Runtime on-call (`#getstudy-oncall`).

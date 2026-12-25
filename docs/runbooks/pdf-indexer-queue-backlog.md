# Runbook: PDF Indexer Queue Backlog or Worker Stalls

**Alert symptoms (ticket / page):**
- Queued PDF indexing jobs waiting `> 10 min` or dead-letter count increasing (`get_pdf_index_health`).
- Zero active worker heartbeats in the last 3 minutes (`document_internal.worker_heartbeats`).

**First checks:**
1. Inspect live worker health via CLI or `/admin/workers`:
   ```bash
   python scripts/index_pdf.py --health
   ```
2. Check `queue.queued_count`, `recent_24h.failed_count`, and active `workers.list` timestamps.
3. Inspect host container runtime status and verify no orphaned parser containers or OOM kills occurred under `memory`/`pids` sandbox caps.
4. Confirm the embedding endpoint (`POST /embed-passages`) is responsive if `GETSTUDY_PDF_SEMANTIC=1` is enabled; lexical indexing continues independently if semantic embedding is explicitly disabled during mitigation.

**Escalate to:** Infrastructure / Workers on-call (`#getstudy-oncall`).

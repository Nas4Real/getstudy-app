export type DocumentIndexStatus = 'ready' | 'queued' | 'indexing' | 'failed' | 'not_indexed' | 'unsupported';

export interface DocumentIndexState {
  status: DocumentIndexStatus;
  attemptCount: number;
  canRetry: boolean;
  retriesRemaining: number;
}

export type RetryDocumentIndexResult =
  | { ok: true; status: 'queued'; retriesRemaining: number }
  | { ok: false; error: string };

const VALID_INDEX_STATUSES: ReadonlySet<string> = new Set([
  'ready',
  'queued',
  'indexing',
  'failed',
  'not_indexed',
  'unsupported',
]);

export function parseDocumentIndexStatus(value: unknown): DocumentIndexStatus {
  return typeof value === 'string' && VALID_INDEX_STATUSES.has(value)
    ? (value as DocumentIndexStatus)
    : 'not_indexed';
}

export function normalizeDocumentIdBatch(documentIds: readonly string[], maxBatch = 50): string[] {
  return Array.from(new Set(documentIds.filter((id) => typeof id === 'string' && id.length > 0))).slice(0, maxBatch);
}

export function mapDocumentIndexStatusRows(
  rows: ReadonlyArray<{
    document_id?: string | null;
    status?: string | null;
    attempt_count?: number | null;
    can_retry?: boolean | null;
    retries_remaining?: number | null;
  }>,
): Record<string, DocumentIndexState> {
  const map: Record<string, DocumentIndexState> = {};
  for (const row of rows) {
    if (!row.document_id) continue;
    map[row.document_id] = {
      status: parseDocumentIndexStatus(row.status),
      attemptCount: typeof row.attempt_count === 'number' && row.attempt_count >= 0 ? row.attempt_count : 0,
      canRetry: Boolean(row.can_retry),
      retriesRemaining:
        typeof row.retries_remaining === 'number' && row.retries_remaining >= 0 ? row.retries_remaining : 0,
    };
  }
  return map;
}

export function parseRetryDocumentIndexResult(data: unknown): RetryDocumentIndexResult {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (record.status === 'queued') {
      return {
        ok: true,
        status: 'queued',
        retriesRemaining:
          typeof record.retries_remaining === 'number' && record.retries_remaining >= 0
            ? record.retries_remaining
            : 0,
      };
    }
    if (typeof record.error === 'string' && record.error) {
      return { ok: false, error: record.error };
    }
  }
  return { ok: false, error: 'unknown_error' };
}

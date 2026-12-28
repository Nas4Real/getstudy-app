export type DocumentIndexStatus = 'ready' | 'queued' | 'indexing' | 'failed' | 'not_indexed' | 'unsupported';

export type AttachmentUiLifecycleState =
  | 'queued'
  | 'indexing'
  | 'ready'
  | 'temporarily_unavailable'
  | 'unsupported'
  | 'failed'
  | 'removed';

export interface DocumentIndexState {
  status: DocumentIndexStatus;
  attemptCount: number;
  canRetry: boolean;
  retriesRemaining: number;
}

export interface AttachmentUiStatusPresentation {
  readonly state: AttachmentUiLifecycleState;
  readonly shortLabel: string;
  readonly detail: string;
  readonly tone: 'ready' | 'active' | 'warn' | 'error' | 'muted';
  readonly canRetry: boolean;
  readonly isTerminal: boolean;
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

/**
 * Resolves the 7-state student-facing attachment lifecycle presentation (PR A2):
 *   1. queued                  - Uploaded, awaiting background indexing
 *   2. indexing                - OCR / page processing in progress
 *   3. ready                   - Ready for grounded AI retrieval
 *   4. temporarily_unavailable - Status lookup / worker temporarily unavailable
 *   5. unsupported             - Stored only (file type unsupported for AI indexing)
 *   6. failed                  - Indexing failed (with explicit retry action when allowed)
 *   7. removed                 - Document deleted or no longer authorized
 */
export function resolveAttachmentUiStatus(
  state: DocumentIndexState | null | undefined,
  options?: { readonly lookupError?: boolean; readonly checked?: boolean },
): AttachmentUiStatusPresentation {
  if (options?.lookupError) {
    return {
      state: 'temporarily_unavailable',
      shortLabel: 'Temporarily unavailable',
      detail: 'Could not verify indexing status right now. Try again shortly.',
      tone: 'warn',
      canRetry: false,
      isTerminal: false,
    };
  }
  if (!state) {
    if (options?.checked) {
      return {
        state: 'removed',
        shortLabel: 'Removed or unauthorized',
        detail: 'This document is no longer available in your library.',
        tone: 'error',
        canRetry: false,
        isTerminal: true,
      };
    }
    return {
      state: 'queued',
      shortLabel: 'Awaiting indexing',
      detail: 'Uploaded and queued for background indexing.',
      tone: 'warn',
      canRetry: false,
      isTerminal: false,
    };
  }

  switch (state.status) {
    case 'ready':
      return {
        state: 'ready',
        shortLabel: 'Ready for AI',
        detail: 'Indexed and ready for grounded citations.',
        tone: 'ready',
        canRetry: false,
        isTerminal: true,
      };
    case 'indexing':
      return {
        state: 'indexing',
        shortLabel: 'OCR / indexing…',
        detail: 'Extracting pages and building search passages.',
        tone: 'active',
        canRetry: false,
        isTerminal: false,
      };
    case 'queued':
      return {
        state: 'queued',
        shortLabel: 'Awaiting indexing',
        detail: 'Uploaded and waiting for the background indexing worker.',
        tone: 'warn',
        canRetry: false,
        isTerminal: false,
      };
    case 'not_indexed':
      return {
        state: 'queued',
        shortLabel: state.canRetry ? 'Not indexed — retryable' : 'Awaiting indexing',
        detail: 'This file is uploaded and has not been indexed yet.',
        tone: 'warn',
        canRetry: state.canRetry,
        isTerminal: !state.canRetry,
      };
    case 'failed':
      return {
        state: 'failed',
        shortLabel: state.canRetry ? 'Index failed — retry' : 'Index failed',
        detail: state.canRetry
          ? 'Indexing did not finish. You can retry indexing this file.'
          : 'Indexing failed and the retry limit was reached.',
        tone: 'error',
        canRetry: state.canRetry,
        isTerminal: true,
      };
    case 'unsupported':
      return {
        state: 'unsupported',
        shortLabel: 'Stored only',
        detail: 'Stored in your library. AI indexing supports PDF, PNG, and JPEG files.',
        tone: 'muted',
        canRetry: false,
        isTerminal: true,
      };
  }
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

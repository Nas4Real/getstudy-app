import { parseDocumentIndexStatus, type DocumentIndexStatus } from './documentIndexStatus.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Cap client-side WebCrypto arrayBuffer() hashing at 20 MiB to limit memory pressure
 * on lower-RAM mobile devices. Larger files skip preflight cleanly and upload normally.
 */
export const MAX_CLIENT_PREFLIGHT_HASH_BYTES = 20 * 1024 * 1024;

export interface OwnerDocumentDuplicateMatch {
  readonly documentId: string;
  readonly title: string;
  readonly fileName: string;
  readonly indexStatus: DocumentIndexStatus;
  readonly canRetry: boolean;
  readonly hashVerified: boolean;
  readonly storageObjectId: string;
  readonly storageVersion: string;
  readonly createdAt: string;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/**
 * Computes lowercase hex SHA-256 of a Blob/File in the browser or Node via WebCrypto.
 * Returns null if the blob is empty, exceeds MAX_CLIENT_PREFLIGHT_HASH_BYTES, or WebCrypto is unavailable.
 */
export async function computeBlobSha256Hex(
  blob: Blob,
  maxBytes: number = MAX_CLIENT_PREFLIGHT_HASH_BYTES,
): Promise<string | null> {
  if (!blob || blob.size <= 0 || blob.size > maxBytes) return null;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const buffer = await blob.arrayBuffer();
    const digest = await subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, '0');
    }
    return isValidSha256Hex(hex) ? hex : null;
  } catch {
    return null;
  }
}

export interface SequentialHashTask<T> {
  readonly run: () => Promise<T>;
  readonly isCancelled?: () => boolean;
}

/**
 * Bounded concurrency-1 sequential runner for browser SHA-256 preflight hashing.
 * Ensures multi-file drops hash at most 1 file in RAM at a time and skip cancelled/removed items.
 */
export function createSequentialHashRunner() {
  let tail: Promise<void> = Promise.resolve();
  let disposed = false;

  return {
    enqueue<T>(task: SequentialHashTask<T>): Promise<T | null> {
      if (disposed || task.isCancelled?.()) {
        return Promise.resolve(null);
      }
      const next = tail.then(async () => {
        if (disposed || task.isCancelled?.()) return null;
        return await task.run();
      });
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    dispose(): void {
      disposed = true;
    },
  };
}

export function parseOwnerDuplicateMatch(rows: unknown): OwnerDocumentDuplicateMatch | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const first = rows[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return null;
  const rec = first as Record<string, unknown>;
  const documentId = typeof rec.document_id === 'string' ? rec.document_id.trim() : '';
  if (!documentId) return null;
  const fileName = typeof rec.file_name === 'string' ? rec.file_name.trim() : '';
  const rawTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
  const title = rawTitle || fileName || 'Document';
  const storageObjectId = typeof rec.storage_object_id === 'string' ? rec.storage_object_id.trim() : '';
  const storageVersion = typeof rec.storage_version === 'string' ? rec.storage_version : '';
  return {
    documentId,
    title,
    fileName,
    indexStatus: parseDocumentIndexStatus(rec.index_status),
    canRetry: Boolean(rec.can_retry),
    hashVerified: rec.hash_verified === true,
    storageObjectId,
    storageVersion,
    createdAt: typeof rec.created_at === 'string' ? rec.created_at : '',
  };
}

/**
 * Verifies a refreshed pre-attach lookup still refers to the exact same live document,
 * storage object, storage version, and verification status (protecting against cross-tab
 * deletion or file replacement between drop and attach).
 */
export function isDuplicateMatchStillCurrent(
  original: OwnerDocumentDuplicateMatch,
  refreshed: OwnerDocumentDuplicateMatch | null,
): refreshed is OwnerDocumentDuplicateMatch {
  if (!refreshed) return false;
  if (refreshed.documentId !== original.documentId) return false;
  if (original.storageObjectId && refreshed.storageObjectId !== original.storageObjectId) {
    return false;
  }
  if (refreshed.storageVersion !== original.storageVersion) return false;
  if (original.hashVerified && !refreshed.hashVerified) return false;
  return true;
}

export function describeDuplicateIndexStatus(
  status: DocumentIndexStatus,
  hashVerified: boolean,
): {
  readonly label: string;
  readonly tone: 'ready' | 'pending' | 'failed' | 'neutral';
} {
  // Never claim "Already indexed" unless matched against worker-verified page_evidence.source_sha256.
  if (!hashVerified) {
    if (status === 'failed') {
      return { label: 'Possible duplicate · Indexing failed', tone: 'failed' };
    }
    if (status === 'indexing' || status === 'queued') {
      return { label: 'Possible duplicate · Indexing', tone: 'pending' };
    }
    return { label: 'Possible duplicate in your library', tone: 'neutral' };
  }

  switch (status) {
    case 'ready':
      return { label: 'Already indexed · Ready to use', tone: 'ready' };
    case 'indexing':
      return { label: 'Already in your library · Indexing', tone: 'pending' };
    case 'queued':
      return { label: 'Already in your library · Queued', tone: 'pending' };
    case 'failed':
      return { label: 'Already in your library · Indexing failed', tone: 'failed' };
    default:
      return { label: 'Already in your library', tone: 'neutral' };
  }
}

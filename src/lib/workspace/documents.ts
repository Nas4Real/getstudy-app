import type { Tables } from '@backend/database.types';
import type { SessionAttachedFile } from '@/types';
import { check, type Client } from './data';
import { fileKindFromMeta, fileSizeLabel, mapAttachedFileRow } from './attachedFiles';
import { buildCompleteFolderPathOptions, type DocumentFolderPathOption } from './folderPaths';
import { buildSafeSignedDownloadUrl } from './downloadUrl';
import {
  mapDocumentIndexStatusRows,
  normalizeDocumentIdBatch,
  parseRetryDocumentIndexResult,
  resolveAttachmentUiStatus,
  type AttachmentUiLifecycleState,
  type AttachmentUiStatusPresentation,
  type DocumentIndexState,
  type DocumentIndexStatus,
  type RetryDocumentIndexResult,
} from './documentIndexStatus';
import {
  computeBlobSha256Hex,
  isDuplicateMatchStillCurrent,
  isValidSha256Hex,
  parseOwnerDuplicateMatch,
  type OwnerDocumentDuplicateMatch,
} from './documentDedup';

export type {
  AttachmentUiLifecycleState,
  AttachmentUiStatusPresentation,
  DocumentIndexState,
  DocumentIndexStatus,
  OwnerDocumentDuplicateMatch,
  RetryDocumentIndexResult,
};
export { computeBlobSha256Hex, isValidSha256Hex, resolveAttachmentUiStatus };

export const documentCategories = {
  problem_set: 'Devoir / TD',
  course_notes: 'Course Notes',
  past_exam: 'Past Exam',
  summary: 'Summary Sheet',
  schedule: 'Timetable / Schedule',
} as const;
export type DocumentCategory = keyof typeof documentCategories;
export type DocumentFolder = Pick<Tables<'document_folders'>, 'id' | 'name'>;
export type { DocumentFolderPathOption };
export { buildCompleteFolderPathOptions };

export interface FolderPathCursor {
  path: string;
  id: string;
}

export interface FolderPathPage {
  items: DocumentFolderPathOption[];
  nextCursor: FolderPathCursor | null;
}

export async function readDocumentFolderPaths(
  client: Client,
  options: { search?: string; pageSize?: number; cursor?: FolderPathCursor | null } = {},
): Promise<FolderPathPage> {
  const limit = Math.min(Math.max(options.pageSize ?? 50, 1), 100);
  const searchTerm = (options.search ?? '').trim();
  const res = await client.rpc('list_document_folder_paths', {
    p_search: searchTerm || undefined,
    p_limit: limit + 1,
    p_cursor_path: options.cursor?.path,
    p_cursor_id: options.cursor?.id,
  });
  if (isMissingSchemaObjectError(res.error)) {
    throw new Error('Paged folder path resolution requires applying the latest Supabase migration.');
  }
  const rows = check(res) ?? [];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows.at(-1);
  const nextCursor: FolderPathCursor | null =
    hasMore && lastRow ? { path: lastRow.full_path, id: lastRow.id } : null;

  return {
    items: pageRows.map((row) => ({
      id: row.id,
      name: row.name,
      parentId: row.parent_id,
      path: row.full_path,
    })),
    nextCursor,
  };
}

export async function readAllDocumentFolders(client: Client): Promise<DocumentFolderPathOption[]> {
  const all: DocumentFolderPathOption[] = [];
  let cursor: FolderPathCursor | null = null;
  for (let page = 0; page < 50; page += 1) {
    const result = await readDocumentFolderPaths(client, { pageSize: 100, cursor });
    all.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) {
      return [{ id: null, name: 'Documents', parentId: null, path: 'Documents' }, ...all];
    }
  }
  throw new Error('Folder list exceeded the 5,000-folder full-load limit; use paged folder search.');
}
export interface DocumentUploadData {
  title: string;
  subjectId: string | null;
  category: DocumentCategory;
  file: File;
  contentSha256?: string | null;
}
export interface DocumentReservation { id: string; storagePath: string }

export async function findOwnerDocumentBySha256(
  client: Client,
  contentSha256: string,
): Promise<OwnerDocumentDuplicateMatch | null> {
  const normalized = contentSha256.trim().toLowerCase();
  if (!isValidSha256Hex(normalized)) return null;
  const res = await client.rpc('find_owner_document_by_sha256', {
    p_content_sha256: normalized,
  });
  if (isMissingSchemaObjectError(res.error)) return null;
  if (res.error) return null;
  return parseOwnerDuplicateMatch(res.data);
}

/**
 * Revalidates a duplicate suggestion against the live session, storage identity/version,
 * hash verification status, and current indexing state right before attaching.
 * UX safeguard only — server-side Fence 1 & Fence 2 remain authoritative.
 */
export async function verifyOwnerDocumentStillAttachable(
  client: Client,
  match: OwnerDocumentDuplicateMatch,
  expectedSha256: string | null | undefined,
): Promise<
  | { readonly attachable: true; readonly refreshed: OwnerDocumentDuplicateMatch }
  | { readonly attachable: false; readonly refreshed: OwnerDocumentDuplicateMatch | null }
> {
  if (!expectedSha256 || !isValidSha256Hex(expectedSha256.trim().toLowerCase())) {
    return { attachable: false, refreshed: null };
  }
  const refreshed = await findOwnerDocumentBySha256(client, expectedSha256);
  if (!isDuplicateMatchStillCurrent(match, refreshed)) {
    return { attachable: false, refreshed };
  }
  return { attachable: true, refreshed };
}

export async function readDocumentsIndexStatus(
  client: Client,
  documentIds: readonly string[],
): Promise<Record<string, DocumentIndexState>> {
  const uniqueIds = normalizeDocumentIdBatch(documentIds, 50);
  if (uniqueIds.length === 0) return {};
  const rows = check(await client.rpc('get_documents_index_status', { p_document_ids: uniqueIds })) ?? [];
  return mapDocumentIndexStatusRows(rows);
}

/**
 * Non-blocking post-Storage confirmation wake hint (PR A2 Refinement #4).
 * Strictly invoked AFTER Storage publication or manual retry is confirmed;
 * never fails the upload/retry if offline or unconfigured (30m schedule is the backstop).
 */
export function notifyDocumentIndexWake(documentId: string): void {
  if (typeof window === 'undefined' || !documentId) return;
  void fetch('/api/documents/index-wake', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ documentId }),
    cache: 'no-store',
    keepalive: true,
  }).catch(() => {});
}

export async function retryDocumentIndex(
  client: Client,
  documentId: string,
): Promise<RetryDocumentIndexResult> {
  const data = check(await client.rpc('retry_document_index', { p_document_id: documentId }));
  const parsed = parseRetryDocumentIndexResult(data);
  if (parsed.ok) {
    notifyDocumentIndexWake(documentId);
  }
  return parsed;
}

const bucket = 'study-documents';
const uploadTypes: Record<string, readonly string[]> = {
  pdf: ['application/pdf'], doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  txt: ['text/plain'], tex: ['text/plain', 'application/x-tex', 'text/x-tex'],
  png: ['image/png'], jpg: ['image/jpeg'], jpeg: ['image/jpeg'],
};

export { fileKindFromMeta, fileSizeLabel, mapAttachedFileRow };

function isMissingSchemaObjectError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === 'PGRST205' || error.code === 'PGRST204' || error.code === '42P01' || error.code === '42703' || error.code === 'PGRST202') {
    return true;
  }
  const msg = (error.message ?? '').toLowerCase();
  return msg.includes('schema cache') || msg.includes('does not exist');
}

export async function readEventDocuments(client: Client, eventId: string): Promise<SessionAttachedFile[]> {
  const res = await client
    .from('event_library_documents')
    .select('document_id,title,file_name,storage_path,mime_type,size_bytes')
    .eq('event_id', eventId)
    .order('title')
    .order('document_id');
  if (isMissingSchemaObjectError(res.error)) {
    throw new Error('Direct event attachments require applying the latest Supabase migration.');
  }
  const rows = check(res) ?? [];
  return rows
    .map((row) => mapAttachedFileRow(row, 'session'))
    .filter((item): item is SessionAttachedFile => item !== null);
}

export interface AttachableLibraryCursor {
  preferredMatch: boolean;
  createdAt: string;
  id: string;
}

export interface AttachableLibraryPage {
  items: SessionAttachedFile[];
  nextCursor: AttachableLibraryCursor | null;
}

export interface AttachableLibraryQuery {
  eventId?: string;
  preferredSubjectId?: string;
  search?: string;
  pageSize?: number;
  cursor?: AttachableLibraryCursor | null;
}

export async function readAttachableLibraryDocuments(
  client: Client,
  options: AttachableLibraryQuery = {},
): Promise<AttachableLibraryPage> {
  const limit = Math.min(Math.max(options.pageSize ?? 25, 1), 50);
  const searchTerm = (options.search ?? '').trim();
  const res = await client.rpc('search_attachable_library_documents', {
    p_event_id: options.eventId ?? undefined,
    p_preferred_subject_id: options.preferredSubjectId ?? undefined,
    p_search: searchTerm || undefined,
    p_limit: limit + 1,
    p_cursor_preferred: options.cursor?.preferredMatch,
    p_cursor_created_at: options.cursor?.createdAt,
    p_cursor_id: options.cursor?.id,
  });

  if (isMissingSchemaObjectError(res.error)) {
    throw new Error('Library document search requires applying the latest Supabase migration.');
  }

  const rows = check(res) ?? [];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows.at(-1);
  const nextCursor: AttachableLibraryCursor | null =
    hasMore && lastRow
      ? {
          preferredMatch: Boolean(lastRow.preferred_match),
          createdAt: lastRow.created_at,
          id: lastRow.id,
        }
      : null;

  return {
    items: pageRows
      .map((row) => mapAttachedFileRow(row, 'session'))
      .filter((item): item is SessionAttachedFile => item !== null),
    nextCursor,
  };
}

export async function attachEventDocument(client: Client, eventId: string, documentId: string): Promise<void> {
  const result = await client.from('event_documents').insert({ event_id: eventId, document_id: documentId });
  if (result.error?.code === '23505') return;
  if (isMissingSchemaObjectError(result.error)) {
    throw new Error('Direct event attachments require applying the latest Supabase migration.');
  }
  check(result);
}

export async function detachEventDocument(client: Client, eventId: string, documentId: string): Promise<void> {
  const result = await client.from('event_documents').delete().eq('event_id', eventId).eq('document_id', documentId);
  if (isMissingSchemaObjectError(result.error)) {
    throw new Error('Direct event attachments require applying the latest Supabase migration.');
  }
  check(result);
}

export async function detachChapterDocument(client: Client, chapterId: string, documentId: string): Promise<void> {
  check(await client.from('chapter_documents').delete().eq('chapter_id', chapterId).eq('document_id', documentId));
}

function uploadContentType(file: File) {
  if (file.size === 0 || file.size > 50 * 1024 * 1024) throw new Error('Choose a nonempty file up to 50 MB.');
  if (file.name.length > 240 || /[\/\\\u0000-\u001f\u007f]/u.test(file.name)) throw new Error('Choose a file with a valid name up to 240 characters.');
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  const allowed = Object.hasOwn(uploadTypes, extension) ? uploadTypes[extension] : undefined;
  if (!allowed) throw new Error('Choose a PDF, DOC, DOCX, TXT, TEX, PNG, or JPEG file.');
  if (!file.type || file.type === 'application/octet-stream') return allowed[0];
  if (!allowed.includes(file.type)) throw new Error('The file type does not match its extension.');
  return file.type;
}

const pageSize = 25;

export interface DirectoryQuery {
  folderId: string | null;
  search: string;
  page: number;
}

function literalSearch(search: string) {
  return JSON.stringify(search.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
}

function directoryPage<T>(rows: T[]) {
  return { rows: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
}

export async function readDirectoryFolders(client: Client, { folderId, search, page }: DirectoryQuery) {
  const query = client.from('document_folders').select('id,name').order('name').order('id');
  if (folderId === null) query.is('parent_id', null);
  else query.eq('parent_id', folderId);
  if (search) query.or('name.imatch.' + literalSearch(search));
  const start = page * pageSize;
  return directoryPage(check(await query.range(start, start + pageSize)) ?? []);
}

export async function readDirectoryFiles(client: Client, { folderId, search, page }: DirectoryQuery) {
  const query = client.from('library_documents')
    .select('id,title,file_name,category,created_at,storage_path,size_bytes,subject_name,subject_color')
    .order('created_at', { ascending: false }).order('id');
  if (folderId === null) query.is('folder_id', null);
  else query.eq('folder_id', folderId);
  if (search) {
    const pattern = literalSearch(search);
    query.or(['title', 'file_name', 'subject_name'].map((field) => field + '.imatch.' + pattern).join(','));
  }
  const start = page * pageSize;
  return directoryPage(check(await query.range(start, start + pageSize)) ?? []);
}

export async function readPendingUploads(client: Client, { folderId, page }: DirectoryQuery) {
  const query = client.from('pending_documents').select('id,title,file_name')
    .order('created_at', { ascending: false }).order('id');
  if (folderId === null) query.is('folder_id', null);
  else query.eq('folder_id', folderId);
  const start = page * pageSize;
  return directoryPage(check(await query.range(start, start + pageSize)) ?? []);
}

export async function uploadDocument(client: Client, folderId: string | null, input: DocumentUploadData,
  reservation: DocumentReservation | undefined, onReserved: (value: DocumentReservation) => void) {
  const contentType = uploadContentType(input.file);
  if (!reservation) {
    const resolvedSha256 = isValidSha256Hex(input.contentSha256)
      ? input.contentSha256
      : await computeBlobSha256Hex(input.file);
    const row = check(await client.from('documents').insert({
      title: input.title,
      file_name: input.file.name,
      folder_id: folderId,
      subject_id: input.subjectId,
      category: input.category,
      ...(resolvedSha256 ? { content_sha256: resolvedSha256 } : {}),
    }).select('id,storage_path').single());
    if (!row?.storage_path) throw new Error('The upload could not be registered.');
    reservation = { id: row.id, storagePath: row.storage_path };
    onReserved(reservation);
  } else {
    const published = check(await client.from('library_documents').select('id').eq('id', reservation.id).maybeSingle());
    if (published) return;
  }

  // The SDK uses the Blob's type for multipart uploads, including browser files without a MIME type.
  const file = input.file.type === contentType ? input.file : input.file.slice(0, input.file.size, contentType);
  const uploaded = await client.storage.from(bucket).upload(reservation.storagePath, file, { contentType, upsert: false });
  if (!uploaded.error) {
    notifyDocumentIndexWake(reservation.id);
    return;
  }
  // Storage may have completed the upload before the connection failed.
  const published = await client.from('library_documents').select('id').eq('id', reservation.id).maybeSingle();
  if (!published.data) throw new Error('Upload failed. Retry to use the same upload registration.');
  notifyDocumentIndexWake(reservation.id);
}

export async function discardPendingDocument(client: Client, id: string) {
  // The database rejects removing a registration once its Storage object exists.
  const result = await client.from('documents').delete().eq('id', id);
  if (result.error?.code === '23514') return false;
  check(result);
  return true;
}

export async function removeDocument(client: Client, document: DocumentReservation) {
  check(await client.storage.from(bucket).remove([document.storagePath]));
  check(await client.from('documents').delete().eq('id', document.id));
}

function triggerDownloadLink(href: string, fileName: string) {
  const link = document.createElement('a');
  link.href = href;
  link.download = fileName;
  link.rel = 'noopener noreferrer';
  document.body.append(link);
  link.click();
  link.remove();
}

export async function downloadDocument(client: Client, storagePath: string, fileName: string) {
  // Prefer a short-lived signed download URL so browsers stream large PDFs
  // directly from Storage without buffering the entire file in JS heap memory.
  // Request without `{ download }` and append `?download=` once cleanly to avoid
  // `@supabase/storage-js` double-encoding non-ASCII / special filenames.
  const signed = await client.storage.from(bucket).createSignedUrl(storagePath, 60);
  const safeUrl =
    !signed.error && signed.data?.signedUrl
      ? buildSafeSignedDownloadUrl(signed.data.signedUrl, fileName, process.env.NEXT_PUBLIC_SUPABASE_URL)
      : null;

  if (safeUrl) {
    // Lightweight 0-byte HEAD preflight prevents cross-origin error pages from
    // navigating the workspace tab away on a delete race or Storage 4xx/5xx.
    let headOk = false;
    try {
      const preflight = await fetch(safeUrl, { method: 'HEAD', credentials: 'omit' });
      if (preflight.ok) {
        headOk = true;
      } else if (preflight.status === 404 || preflight.status === 400 || preflight.status === 403) {
        throw new Error('That file is no longer available.');
      }
    } catch (cause) {
      if (cause instanceof Error && cause.message === 'That file is no longer available.') {
        throw cause;
      }
      // CORS/network preflight error: fall through cleanly to Blob download fallback.
    }
    if (headOk) {
      triggerDownloadLink(safeUrl, fileName);
      return;
    }
  }

  // Fallback when signed URLs or HEAD preflight are unavailable.
  const file = check(await client.storage.from(bucket).download(storagePath));
  if (!file) throw new Error('That file is no longer available.');
  const url = URL.createObjectURL(file);
  triggerDownloadLink(url, fileName);
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

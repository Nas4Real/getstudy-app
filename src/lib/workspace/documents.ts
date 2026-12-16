import type { Tables } from '@backend/database.types';
import { check, type Client } from './data';
import { buildSafeSignedDownloadUrl } from './downloadUrl';
import {
  mapDocumentIndexStatusRows,
  normalizeDocumentIdBatch,
  parseRetryDocumentIndexResult,
  type DocumentIndexState,
  type DocumentIndexStatus,
  type RetryDocumentIndexResult,
} from './documentIndexStatus';

export type { DocumentIndexState, DocumentIndexStatus, RetryDocumentIndexResult };

export const documentCategories = {
  problem_set: 'Devoir / TD', course_notes: 'Course Notes', past_exam: 'Past Exam', summary: 'Summary Sheet',
} as const;
export type DocumentCategory = keyof typeof documentCategories;
export type DocumentFolder = Pick<Tables<'document_folders'>, 'id' | 'name'>;
export interface DocumentFolderPathOption {
  id: string | null;
  name: string;
  parentId: string | null;
  path: string;
}

export async function readAllDocumentFolders(client: Client): Promise<DocumentFolderPathOption[]> {
  const rows = check(
    await client
      .from('document_folders')
      .select('id,name,parent_id')
      .order('name')
      .order('id')
  ) ?? [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const resolvePath = (id: string): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let currentId: string | null = id;
    while (currentId && !seen.has(currentId)) {
      seen.add(currentId);
      const node = byId.get(currentId);
      if (!node) break;
      parts.unshift(node.name);
      currentId = node.parent_id;
    }
    return ['Documents', ...parts].join(' / ');
  };
  const options: DocumentFolderPathOption[] = [
    { id: null, name: 'Documents', parentId: null, path: 'Documents' },
    ...rows.map((row) => ({
      id: row.id,
      name: row.name,
      parentId: row.parent_id,
      path: resolvePath(row.id),
    })),
  ];
  return [
    options[0],
    ...options.slice(1).sort((a, b) => a.path.localeCompare(b.path)),
  ];
}
export interface DocumentUploadData {
  title: string;
  subjectId: string | null;
  category: DocumentCategory;
  file: File;
}
export interface DocumentReservation { id: string; storagePath: string }

export async function readDocumentsIndexStatus(
  client: Client,
  documentIds: readonly string[],
): Promise<Record<string, DocumentIndexState>> {
  const uniqueIds = normalizeDocumentIdBatch(documentIds, 50);
  if (uniqueIds.length === 0) return {};
  const rows = check(await client.rpc('get_documents_index_status', { p_document_ids: uniqueIds })) ?? [];
  return mapDocumentIndexStatusRows(rows);
}

export async function retryDocumentIndex(
  client: Client,
  documentId: string,
): Promise<RetryDocumentIndexResult> {
  const data = check(await client.rpc('retry_document_index', { p_document_id: documentId }));
  return parseRetryDocumentIndexResult(data);
}

const bucket = 'study-documents';
const uploadTypes: Record<string, readonly string[]> = {
  pdf: ['application/pdf'], doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  txt: ['text/plain'], tex: ['text/plain', 'application/x-tex', 'text/x-tex'],
  png: ['image/png'], jpg: ['image/jpeg'], jpeg: ['image/jpeg'],
};

export function fileSizeLabel(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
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
    const row = check(await client.from('documents').insert({
      title: input.title, file_name: input.file.name, folder_id: folderId, subject_id: input.subjectId, category: input.category,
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
  if (!uploaded.error) return;
  // Storage may have completed the upload before the connection failed.
  const published = await client.from('library_documents').select('id').eq('id', reservation.id).maybeSingle();
  if (!published.data) throw new Error('Upload failed. Retry to use the same upload registration.');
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

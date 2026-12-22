import type { SessionAttachedFile } from '@/types';

export interface RawAttachedFileRow {
  chapter_id?: string | null;
  document_id?: string | null;
  id?: string | null;
  title?: string | null;
  file_name?: string | null;
  storage_path?: string | null;
  mime_type?: string | null;
  size_bytes?: number | null;
}

export function fileSizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : bytes >= 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`;
}

export function fileKindFromMeta(fileName: string, mimeType?: string | null): SessionAttachedFile['type'] {
  const mime = (mimeType ?? '').toLowerCase();
  const ext = fileName.split('.').at(-1)?.toLowerCase() ?? '';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return 'image';
  return 'doc';
}

export function mapAttachedFileRow(
  row: RawAttachedFileRow,
  source: SessionAttachedFile['source'] = 'session',
  chapterTitle?: string,
): SessionAttachedFile | null {
  const id = row.document_id ?? row.id;
  if (!id || !row.storage_path || !row.file_name) return null;
  const chapterId = row.chapter_id ?? undefined;
  return {
    id,
    title: row.title || row.file_name,
    fileName: row.file_name,
    storagePath: row.storage_path,
    size: fileSizeLabel(Number(row.size_bytes ?? 0)),
    type: fileKindFromMeta(row.file_name, row.mime_type),
    mimeType: row.mime_type || 'application/octet-stream',
    source,
    chapterId: source === 'chapter' ? chapterId : undefined,
    directAttached: source === 'session',
    chapterLinks: source === 'chapter' && chapterId ? [{ chapterId, chapterTitle }] : [],
  };
}

export function mergeExamAttachedFiles(
  directRows: readonly RawAttachedFileRow[],
  chapterRows: readonly RawAttachedFileRow[],
  chapterTitlesById: ReadonlyMap<string, string> = new Map(),
): SessionAttachedFile[] {
  const merged = new Map<string, SessionAttachedFile>();

  for (const row of directRows) {
    const mapped = mapAttachedFileRow(row, 'session');
    if (!mapped) continue;
    merged.set(mapped.id, { ...mapped, directAttached: true, chapterLinks: [] });
  }

  for (const row of chapterRows) {
    const chapterId = row.chapter_id ?? undefined;
    const chapterTitle = chapterId ? chapterTitlesById.get(chapterId) : undefined;
    const mapped = mapAttachedFileRow(row, 'chapter', chapterTitle);
    if (!mapped) continue;
    const existing = merged.get(mapped.id);
    if (!existing) {
      merged.set(mapped.id, mapped);
      continue;
    }
    const existingLinks = existing.chapterLinks ?? [];
    if (chapterId && !existingLinks.some((link) => link.chapterId === chapterId)) {
      const nextLinks = [...existingLinks, { chapterId, chapterTitle }];
      merged.set(mapped.id, {
        ...existing,
        chapterId: existing.chapterId ?? nextLinks[0]?.chapterId,
        chapterLinks: nextLinks,
      });
    }
  }

  return Array.from(merged.values());
}

export type DetachAttachmentAction =
  | { kind: 'direct' }
  | { kind: 'chapter'; chapterId: string };

export function applyAttachmentDetach(
  files: readonly SessionAttachedFile[],
  documentId: string,
  action: DetachAttachmentAction,
): SessionAttachedFile[] {
  const next: SessionAttachedFile[] = [];
  for (const file of files) {
    if (file.id !== documentId) {
      next.push(file);
      continue;
    }
    const directAttached = action.kind === 'direct' ? false : Boolean(file.directAttached ?? file.source !== 'chapter');
    const prevLinks = file.chapterLinks ?? (file.chapterId ? [{ chapterId: file.chapterId }] : []);
    const chapterLinks =
      action.kind === 'chapter'
        ? prevLinks.filter((link) => link.chapterId !== action.chapterId)
        : prevLinks;

    if (!directAttached && chapterLinks.length === 0) {
      continue;
    }
    next.push({
      ...file,
      directAttached,
      chapterLinks,
      source: directAttached ? 'session' : 'chapter',
      chapterId: chapterLinks[0]?.chapterId,
    });
  }
  return next;
}

export function applyAttachmentDirectAttach(
  files: readonly SessionAttachedFile[],
  doc: SessionAttachedFile,
): SessionAttachedFile[] {
  const existing = files.find((item) => item.id === doc.id);
  if (!existing) {
    return [
      ...files,
      {
        ...doc,
        source: 'session',
        directAttached: true,
        chapterLinks: [],
      },
    ];
  }
  return files.map((item) =>
    item.id === doc.id
      ? {
          ...item,
          source: 'session',
          directAttached: true,
        }
      : item,
  );
}

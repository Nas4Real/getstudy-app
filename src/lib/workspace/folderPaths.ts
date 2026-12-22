export interface RawDocumentFolderRow {
  id: string;
  name: string;
  parent_id: string | null;
}

export interface DocumentFolderPathOption {
  id: string | null;
  name: string;
  parentId: string | null;
  path: string;
}

/**
 * Resolves full folder paths from a complete owner folder set while explicitly
 * rejecting cyclic or incomplete ancestry instead of emitting truncated paths.
 */
export function buildCompleteFolderPathOptions(
  rows: readonly RawDocumentFolderRow[],
  maxDepth = 64,
): DocumentFolderPathOption[] {
  const byId = new Map(rows.map((row) => [row.id, row]));

  const resolvePath = (id: string): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let currentId: string | null = id;
    while (currentId) {
      if (seen.has(currentId)) {
        throw new Error('Cyclic folder ancestry detected.');
      }
      if (seen.size >= maxDepth) {
        throw new Error('Folder nesting depth exceeded maximum supported limit.');
      }
      seen.add(currentId);
      const node = byId.get(currentId);
      if (!node) {
        throw new Error('Incomplete folder ancestry: parent folder is missing.');
      }
      parts.unshift(node.name);
      currentId = node.parent_id;
    }
    return ['Documents', ...parts].join(' / ');
  };

  const options: DocumentFolderPathOption[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    parentId: row.parent_id,
    path: resolvePath(row.id),
  }));

  options.sort((a, b) => a.path.localeCompare(b.path) || (a.id ?? '').localeCompare(b.id ?? ''));
  return [{ id: null, name: 'Documents', parentId: null, path: 'Documents' }, ...options];
}

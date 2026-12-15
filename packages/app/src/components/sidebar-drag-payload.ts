import { resolveFileTreeSelectionAction } from '@/components/file-tree-selection';
import type { FileEntry } from '@/components/file-tree-utils';
import { isDocumentEntry } from '@/components/file-tree-utils';
import type { DocumentIndex } from '@/editor/document-index';
import type { SidebarDragPayload } from '@/lib/sidebar-drag';

export function sidebarDragPayloadForTreePath(
  treePath: string,
  entries: readonly FileEntry[],
  index: DocumentIndex,
  pageMeta?: ReadonlyMap<string, { size?: number | null }>,
): SidebarDragPayload | null {
  const action = resolveFileTreeSelectionAction(treePath, entries);
  if (action.kind === 'none') return null;
  if (action.kind === 'asset') {
    return { v: 2, kind: 'asset', assetPath: action.path, mediaKind: action.mediaKind };
  }
  if (action.kind === 'folder') {
    return { v: 2, kind: 'folder', folderPath: action.path };
  }
  const path = index.pathOf(action.path);
  if (path === undefined) return null;
  const entry = entries.find((item) => isDocumentEntry(item) && item.docName === action.path);
  return {
    v: 2,
    kind: 'doc',
    docName: action.path,
    path,
    size: entry?.size ?? pageMeta?.get(action.path)?.size ?? null,
  };
}

import { readFmRegionWithError } from '@inkeep/openknowledge-core/bridge';
import {
  CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH,
  CLOUD_ASSET_WRITE_LINKED_PATHS_MAX,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { Editor } from '@tiptap/core';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { Doc as YDoc } from 'yjs';
import { pageCoverAssetPath } from '@/components/page-header-utils';
import { assetPathsReferencedBy } from '../asset-link-paths';
import { getEditorPath } from '../extensions/doc-context';

const COVER_KEYS = ['cover', 'banner'] as const;

function coverAssetPaths(editor: Editor): string[] {
  const sync = ySyncPluginKey.getState(editor.state) as { doc?: YDoc } | null | undefined;
  const doc = sync?.doc;
  if (doc === undefined) return [];
  const { map } = readFmRegionWithError(doc.getText('source').toString());
  return COVER_KEYS.flatMap((key) => {
    const path = pageCoverAssetPath(map[key]);
    return path === null ? [] : [path];
  });
}

function isSendable(path: string): boolean {
  return (
    path !== '' && path.length <= CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH && !path.includes('\0')
  );
}

export function pageLinkedAssetPaths(editor: Editor): string[] {
  const documentPath = getEditorPath(editor) ?? undefined;
  const paths = new Set<string>();
  editor.state.doc.descendants((node) => {
    for (const path of assetPathsReferencedBy(node, documentPath)) paths.add(path);
    return true;
  });
  for (const path of coverAssetPaths(editor)) paths.add(path);
  return [...paths].filter(isSendable).slice(0, CLOUD_ASSET_WRITE_LINKED_PATHS_MAX);
}

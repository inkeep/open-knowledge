import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { noteArrivedAssetLinks } from '@/lib/arriving-asset-links';
import { assetPathOfNode } from '../asset-link-paths';
import { getEditorPath } from './doc-context';

function assetPathsBetween(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  sourceDocumentPath: string | undefined,
): Set<string> {
  const paths = new Set<string>();
  if (to <= from) return paths;
  doc.nodesBetween(from, to, (node) => {
    const path = assetPathOfNode(node, sourceDocumentPath);
    if (path !== null) paths.add(path);
    return true;
  });
  return paths;
}

function isRemoteChange(transaction: Transaction): boolean {
  const sync = transaction.getMeta(ySyncPluginKey) as
    | { isChangeOrigin?: boolean; binding?: unknown }
    | undefined;
  return sync?.isChangeOrigin === true && sync.binding === undefined;
}

function arrivedAssetPaths(transaction: Transaction, sourceDocumentPath: string | null): string[] {
  if (!transaction.docChanged || !isRemoteChange(transaction)) return [];
  const before = transaction.before;
  const after = transaction.doc;
  const start = before.content.findDiffStart(after.content);
  if (start === null) return [];
  const end = before.content.findDiffEnd(after.content) ?? {
    a: before.content.size,
    b: after.content.size,
  };
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  const documentPath = sourceDocumentPath ?? undefined;
  const added = assetPathsBetween(after, start, end.b + overlap, documentPath);
  if (added.size === 0) return [];
  const present = assetPathsBetween(before, start, end.a + overlap, documentPath);
  return [...added].filter((path) => !present.has(path));
}

export const ArrivingAssetLinks = Extension.create({
  name: 'arrivingAssetLinks',
  onBeforeCreate() {
    this.editor.on('beforeTransaction', ({ editor, transaction }) => {
      const paths = arrivedAssetPaths(transaction, getEditorPath(editor));
      if (paths.length > 0) noteArrivedAssetLinks(paths);
    });
  },
});

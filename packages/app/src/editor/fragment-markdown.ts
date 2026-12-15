import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared';

export function markdownOfFragment(fragment: Y.XmlFragment): string {
  const root = yXmlFragmentToProseMirrorRootNode(fragment, getSchema(sharedExtensions)).toJSON();
  return new MarkdownManager({
    extensions: sharedExtensions,
    unknownComponents: 'source',
  }).serialize(root);
}

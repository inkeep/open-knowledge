import { fragmentHoldsPendingContent } from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { mdManager, schema } from './md-manager.ts';

export function holdsPendingFragmentContent(document: Y.Doc, witness: string): boolean {
  const fragment = document.getXmlFragment('default');
  const body = mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
  return fragmentHoldsPendingContent(body, document.getText('source').toString(), witness);
}

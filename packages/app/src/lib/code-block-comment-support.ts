import type { HocuspocusProvider } from '@hocuspocus/provider';
import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/protocol-version';
import * as Y from 'yjs';

export const codeBlockCommentProviders = new WeakSet<HocuspocusProvider>();

export function hasCodeBlockCommentAnchor(document: Y.Doc): boolean {
  if (!document.share.has('default')) return false;
  const nodes = document
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === 'codeBlock');
  for (const node of nodes) {
    if (!(node instanceof Y.XmlElement)) continue;
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlText)) continue;
      const hasAnchor = child
        .toDelta()
        .some(({ attributes }: { attributes?: Record<string, unknown> }) =>
          Object.keys(attributes ?? {}).some(
            (name) =>
              name === COMMENT_THREAD_MARK_NAME || name.startsWith(`${COMMENT_THREAD_MARK_NAME}--`),
          ),
        );
      if (hasAnchor) return true;
    }
  }
  return false;
}

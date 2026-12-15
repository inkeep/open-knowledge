import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { replaceRawBody } from './bridge-intake.ts';

/** @deprecated Use documentSourceBytes from @inkeep/openknowledge-core for document admission. */
export function encodedMarkdownDocumentBytes(markdown: string): number {
  const ydoc = new Y.Doc();
  try {
    ydoc.transact(() => {
      replaceRawBody(ydoc, markdown);
    }, AGENT_WRITE_ORIGIN);
    return Y.encodeStateAsUpdate(ydoc).byteLength;
  } finally {
    ydoc.destroy();
  }
}

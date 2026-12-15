import * as Y from 'yjs';
import { composeAndWriteRawBody, type PrecomputedParse } from './bridge-intake.ts';
import type { MarkdownParseEmbedResolver } from './markdown-parse.ts';
import { STAGED_DERIVE_ORIGIN } from './staged-write-origin.ts';
import { captureTransactionUpdate } from './transaction-update.ts';

export function stageFileContentInto(
  doc: Y.Doc,
  content: string,
  precomputed?: PrecomputedParse,
  embedResolver?: MarkdownParseEmbedResolver,
): Uint8Array {
  const update = captureTransactionUpdate(doc, () =>
    doc.transact(() => {
      composeAndWriteRawBody(doc, content, 'file-watcher', embedResolver, precomputed);
    }, STAGED_DERIVE_ORIGIN),
  );
  if (doc.getText('source').toString() !== content) {
    throw new Error('Staged file content did not preserve source bytes');
  }
  return update;
}

export function stageFileContent(
  previous: Uint8Array | undefined,
  content: string,
  precomputed?: PrecomputedParse,
  embedResolver?: MarkdownParseEmbedResolver,
): Uint8Array {
  const staged = new Y.Doc();
  try {
    if (previous) Y.applyUpdate(staged, previous);
    stageFileContentInto(staged, content, precomputed, embedResolver);
    return Y.encodeStateAsUpdate(staged);
  } finally {
    staged.destroy();
  }
}

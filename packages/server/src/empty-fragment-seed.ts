import { createHash } from 'node:crypto';
import type { MarkdownManager } from '@inkeep/openknowledge-core';
import type { Schema } from '@tiptap/pm/model';
import { updateYFragment } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { EMPTY_FRAGMENT_SEED_ORIGIN } from './empty-fragment-seed-origin.ts';
import { mdManager as defaultMdManager, schema as defaultSchema } from './md-manager.ts';

interface SeedLineage {
  readonly docId: string;
  readonly epoch: string;
}

function emptyFragmentSeed(
  lineage: SeedLineage,
  mdManager: MarkdownManager = defaultMdManager,
  schema: Schema = defaultSchema,
): Uint8Array {
  const empty = schema.nodeFromJSON(mdManager.parseWithFallback(''));
  const carrier = new Y.Doc();
  try {
    carrier.clientID = createHash('sha1')
      .update(`empty-fragment:${lineage.docId}:${lineage.epoch}:${JSON.stringify(empty.toJSON())}`)
      .digest()
      .readUInt32BE(0);
    updateYFragment(carrier, carrier.getXmlFragment('default'), empty, {
      mapping: new Map(),
      isOMark: new Map(),
    });
    return Y.encodeStateAsUpdate(carrier);
  } finally {
    carrier.destroy();
  }
}

export function seedEmptyFragment(
  doc: Y.Doc,
  lineage: SeedLineage,
  mdManager?: MarkdownManager,
  schema?: Schema,
): Uint8Array | undefined {
  if (doc.getXmlFragment('default').length > 0) return undefined;
  const seed = emptyFragmentSeed(lineage, mdManager, schema);
  Y.applyUpdate(doc, seed, EMPTY_FRAGMENT_SEED_ORIGIN);
  return seed;
}

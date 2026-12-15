import type { Document } from '@hocuspocus/server';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import * as Y from 'yjs';
import type { StoredHeadEntry, StoredHeadsMentionOptions } from './storage/providers.ts';

export function liveDocument(markdown: string): Document {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return document as Document;
}

export function corpusOf(
  heads: readonly StoredHeadEntry[],
  resident: Readonly<Record<string, string>> = {},
) {
  const asked: (readonly string[])[] = [];
  const limits: number[] = [];
  return {
    asked,
    limits,
    hocuspocus: {
      documents: new Map(
        Object.entries(resident).map(([name, markdown]) => [name, liveDocument(markdown)]),
      ),
    },
    documentCorpusReadService: {
      readStoredHeads: async () => heads,
      readStoredHeadsMentioning: async (
        needles: readonly string[],
        { limit, signal }: StoredHeadsMentionOptions,
      ) => {
        asked.push(needles);
        limits.push(limit);
        signal?.throwIfAborted();
        const matched = heads.filter((head) =>
          needles.some((needle) => head.content.includes(needle)),
        );
        return matched.length > limit
          ? { truncated: true as const }
          : { truncated: false as const, heads: matched };
      },
      readMirroredHead: async () => ({ ok: false as const, reason: 'not-mirrored' as const }),
      statStoredHeads: async () => new Map(),
    },
  };
}

export const head = (name: string, content: string): StoredHeadEntry => ({
  name: storedDocumentPath(name),
  content,
  changeKey: `${name}:1`,
});

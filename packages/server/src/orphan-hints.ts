import type { OrphanHint } from '@inkeep/openknowledge-core/schemas/api';
import { isSystemDoc } from './cc1-broadcast.ts';
import { findHubCandidates } from './hub-candidates.ts';
import type { WriteAdvisoryGate } from './write-advisory-gate.ts';

export interface OrphanHintSources {
  readonly backlinks: (docName: string) => Promise<{ readonly items: readonly unknown[] }>;
  readonly docNames: () => Iterable<string>;
  readonly gate: WriteAdvisoryGate;
}

function orphanHintFor(parentCandidates: readonly string[]): OrphanHint {
  const wikiLinks = parentCandidates.map((candidate) => `[[${candidate}]]`).join(', ');
  return {
    type: 'orphan',
    parentCandidates: [...parentCandidates],
    message: `This doc has no backlinks yet. To make it discoverable, consider linking from a parent hub doc (index/overview files in the folder tree): ${wikiLinks}.`,
  };
}

export function computeOrphanHints(
  docName: string,
  sources: OrphanHintSources,
): Promise<OrphanHint[] | undefined> {
  if (isSystemDoc(docName)) return Promise.resolve(undefined);
  return sources.gate.runDeferringFailures(
    'orphan-hints',
    async () => {
      const fileIndex = new Map<string, true>();
      for (const name of sources.docNames()) fileIndex.set(name, true);
      const candidates = findHubCandidates(docName, fileIndex);
      if (candidates.length === 0) return undefined;
      const { items } = await sources.backlinks(docName);
      return items.length > 0 ? undefined : [orphanHintFor(candidates)];
    },
    () => undefined,
  );
}

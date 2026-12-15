import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { OrphanHint } from '@inkeep/openknowledge-core/schemas/api';
import { wikiLinkStem } from './doc-extensions.ts';
import { findHubCandidates } from './hub-candidates.ts';
import type { WriteAdvisoryGate } from './write-advisory-gate.ts';

export interface OrphanHintSources {
  readonly backlinks: (path: DocumentPath) => Promise<{ readonly items: readonly unknown[] }>;
  readonly documents: () => Iterable<DocumentPath>;
  readonly gate: WriteAdvisoryGate;
}

export interface DocumentOrphanHint extends OrphanHint {
  readonly parentCandidates: DocumentPath[];
}

function orphanHintFor(parentCandidates: readonly DocumentPath[]): DocumentOrphanHint {
  const wikiLinks = parentCandidates
    .map((candidate) => `[[${wikiLinkStem(candidate)}]]`)
    .join(', ');
  return {
    type: 'orphan',
    parentCandidates: [...parentCandidates],
    message: `This doc has no backlinks yet. To make it discoverable, consider linking from a parent hub doc (index/overview files in the folder tree): ${wikiLinks}.`,
  };
}

export function computeOrphanHints(
  path: DocumentPath,
  sources: OrphanHintSources,
): Promise<DocumentOrphanHint[] | undefined> {
  return sources.gate.runDeferringFailures(
    'orphan-hints',
    async () => {
      const candidates = findHubCandidates(path, sources.documents());
      if (candidates.length === 0) return undefined;
      const { items } = await sources.backlinks(path);
      return items.length > 0 ? undefined : [orphanHintFor(candidates)];
    },
    () => undefined,
  );
}

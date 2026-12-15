import { LINK_CANDIDATE_PAGE_CAP } from '@inkeep/openknowledge-core';
import { readAssetReferenceCandidates } from '../asset-reference-candidates.ts';
import { LinkIndexBuildingError } from '../link-graph-errors.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import {
  assessLocalTargets,
  isProjectableToLocalTargetSurfaces,
} from '../local-target-assessment.ts';
import { getLogger } from '../runtime-logger.ts';
import type { DocumentCorpusReadService } from '../storage/document-corpus-read-service.ts';
import type { CatalogSnapshotEntry, DocName } from '../storage/providers.ts';

const log = getLogger('bash:exec-backlinks');

export type FindBacklinks = (
  targets: readonly DocName[],
) => Promise<ReadonlyMap<DocName, readonly string[]> | undefined>;

interface MentioningPage {
  readonly docName: DocName;
  readonly path: string;
  readonly content: string;
}

export type FindMentions = (
  roots: readonly string[],
) => Promise<readonly MentioningPage[] | undefined>;

export function linkGraphBacklinks(
  linkGraph: LinkGraphReads,
  catalog: () => readonly CatalogSnapshotEntry[],
): FindBacklinks {
  return async (targets) => {
    const sourcesByTarget = new Map<DocName, readonly string[]>();
    for (const target of new Set(targets)) {
      try {
        const answer = await linkGraph.backlinks(target, { unindexed: false });
        sourcesByTarget.set(
          target,
          answer.items.map((entry) => entry.path),
        );
      } catch (error) {
        if (error instanceof LinkIndexBuildingError)
          log.info({ target }, 'link index is building; backlinks not computed');
        else
          log.warn(
            { err: error, target },
            'link graph backlinks read failed; backlinks not computed',
          );
        return undefined;
      }
    }
    const paths = new Map(catalog().map((entry) => [entry.name, entry.canonicalPath]));
    const map = new Map<DocName, readonly string[]>();
    for (const [target, sources] of sourcesByTarget) {
      const own = paths.get(target);
      map.set(target, [...new Set(sources)].filter((path) => path !== own).sort());
    }
    return map;
  };
}

export function linksToAny(
  source: DocName,
  content: string,
  targets: ReadonlySet<DocName>,
): boolean {
  return assessLocalTargets(content, source, {
    resolveDocument: (docName) => (targets.has(docName) ? docName : undefined),
    resolveFile: () => undefined,
    resolveFileByBasename: null,
    resolveTolerantDocument: (docName) => (targets.has(docName) ? docName : null),
  }).some(
    (assessment) =>
      assessment.targetKind === 'document' &&
      isProjectableToLocalTargetSurfaces(assessment) &&
      typeof assessment.resolvedTarget === 'string' &&
      targets.has(assessment.resolvedTarget),
  );
}

export function corpusMentions(
  corpus: Pick<DocumentCorpusReadService, 'readStoredHeadsMentioning'>,
  catalog: () => readonly CatalogSnapshotEntry[],
  cap: number = LINK_CANDIDATE_PAGE_CAP,
): FindMentions {
  return async (roots) => {
    const heads = await readAssetReferenceCandidates(corpus, roots, { cap });
    if (heads === undefined) return undefined;
    const paths = new Map(catalog().map((entry) => [entry.name, entry.canonicalPath]));
    return [...heads].flatMap(([docName, content]) => {
      const path = paths.get(docName);
      return path === undefined ? [] : [{ docName, path, content }];
    });
  };
}

import { asTargetNamespace, LINK_CANDIDATE_PAGE_CAP } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { readAssetReferenceCandidates } from '../asset-reference-candidates.ts';
import { LinkIndexBuildingError } from '../link-graph-errors.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import {
  assessLocalTargets,
  isProjectableToLocalTargetSurfaces,
} from '../local-target-assessment.ts';
import { getLogger } from '../runtime-logger.ts';
import type { DocumentCorpusReadService } from '../storage/document-corpus-read-service.ts';
import type { CatalogSnapshotEntry } from '../storage/providers.ts';

const log = getLogger('bash:exec-backlinks');

export type FindBacklinks = (
  targets: readonly DocumentPath[],
) => Promise<ReadonlyMap<DocumentPath, readonly string[]> | undefined>;

interface MentioningPage {
  readonly documentPath: DocumentPath;
  readonly path: string;
  readonly content: string;
}

export type FindMentions = (
  roots: readonly string[],
) => Promise<readonly MentioningPage[] | undefined>;

export function linkGraphBacklinks(linkGraph: LinkGraphReads): FindBacklinks {
  return async (targets) => {
    const sourcesByTarget = new Map<DocumentPath, readonly string[]>();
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
    const map = new Map<DocumentPath, readonly string[]>();
    for (const [target, sources] of sourcesByTarget) {
      map.set(target, [...new Set(sources)].filter((path) => path !== target).sort());
    }
    return map;
  };
}

export function linksToAny(
  source: DocumentPath,
  content: string,
  targets: ReadonlySet<DocumentPath>,
): boolean {
  const documents = asTargetNamespace('document', targets);
  return assessLocalTargets(content, source, {
    resolveDocument: (spelling) => documents.resolve(spelling),
    resolveFile: () => undefined,
    resolveFileByBasename: null,
    resolveTolerantDocument: (spelling) => documents.resolve(spelling) ?? null,
  }).some(
    (assessment) =>
      assessment.targetKind === 'document' &&
      isProjectableToLocalTargetSurfaces(assessment) &&
      typeof assessment.resolvedTarget === 'string' &&
      documents.has(assessment.resolvedTarget),
  );
}

export function corpusMentions(
  corpus: Pick<DocumentCorpusReadService, 'readStoredHeadsMentioning'>,
  catalog: () => readonly Pick<CatalogSnapshotEntry, 'path'>[],
  cap: number = LINK_CANDIDATE_PAGE_CAP,
): FindMentions {
  return async (roots) => {
    const heads = await readAssetReferenceCandidates(corpus, roots, { cap });
    if (heads === undefined) return undefined;
    const listed = new Set(catalog().map((entry) => entry.path));
    return [...heads].flatMap(([path, content]) =>
      listed.has(path) ? [{ documentPath: path, path, content }] : [],
    );
  };
}

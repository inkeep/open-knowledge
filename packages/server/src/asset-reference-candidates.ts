import { posix } from 'node:path';
import { LINK_CANDIDATE_PAGE_CAP } from '@inkeep/openknowledge-core/constants/asset-links';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { encodeHrefPathSegment } from '@inkeep/openknowledge-core/rename-links';
import type { DocumentCorpusReadService } from './storage/document-corpus-read-service.ts';
import type { CappedStoredHeads, StoredHeadEntry } from './storage/providers.ts';

export const ASSET_REFERENCE_NEEDLES_PER_READ = 200;

export function assetReferenceNeedles(assetPaths: Iterable<string>): string[] {
  const needles = new Set<string>();
  for (const path of assetPaths) {
    const basename = posix.basename(path);
    for (const form of [basename, basename.normalize('NFC'), basename.normalize('NFD')]) {
      needles.add(form);
      needles.add(encodeHrefPathSegment(form));
    }
  }
  return [...needles];
}

interface AssetReferenceCandidateSearch {
  readonly cap?: number;
  readonly signal?: AbortSignal;
}

export async function mentionAssetReferences(
  corpus: Pick<DocumentCorpusReadService, 'readStoredHeadsMentioning'>,
  assetPaths: Iterable<string>,
  { cap = LINK_CANDIDATE_PAGE_CAP, signal }: AssetReferenceCandidateSearch,
): Promise<CappedStoredHeads> {
  const needles = assetReferenceNeedles(assetPaths);
  const heads = new Map<DocumentPath, StoredHeadEntry>();
  for (let offset = 0; offset < needles.length; offset += ASSET_REFERENCE_NEEDLES_PER_READ) {
    const batch = needles.slice(offset, offset + ASSET_REFERENCE_NEEDLES_PER_READ);
    const mention = await corpus.readStoredHeadsMentioning(batch, { limit: cap, signal });
    signal?.throwIfAborted();
    if (mention.truncated) return mention;
    for (const head of mention.heads) {
      heads.set(head.name, head);
      if (heads.size > cap) return { truncated: true };
    }
  }
  return { truncated: false, heads: [...heads.values()] };
}

export async function readAssetReferenceCandidates(
  corpus: Pick<DocumentCorpusReadService, 'readStoredHeadsMentioning'>,
  assetPaths: Iterable<string>,
  search: AssetReferenceCandidateSearch = {},
): Promise<ReadonlyMap<DocumentPath, string> | undefined> {
  const mention = await mentionAssetReferences(corpus, assetPaths, search);
  if (mention.truncated) return undefined;
  return new Map(mention.heads.map((head) => [head.name, head.content]));
}

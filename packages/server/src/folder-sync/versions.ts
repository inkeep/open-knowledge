import type { FolderSyncGuardResource } from '@inkeep/openknowledge-core/public-api';
import { wikiLinkStem } from '../doc-extensions.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import type {
  FolderSyncAssetObservation,
  FolderSyncDocumentObservation,
  FolderSyncPathObservation,
} from '../storage/folder-sync-store.ts';
import { folderSyncDigest } from './digest.ts';
import { encodeFolderSyncVersion } from './item-version.ts';

export type FolderSyncParentResource = Extract<
  FolderSyncGuardResource,
  { readonly kind: 'path' }
>['parent'];

export function documentVersion(brainId: string, observed: FolderSyncDocumentObservation): string {
  return encodeFolderSyncVersion({
    resource: 'document',
    projectId: brainId,
    itemId: observed.docId,
    epoch: observed.epoch,
    seq: observed.headSeq,
    pathRevision: observed.pathRevision,
    deleted: observed.deleted,
  });
}

export function assetVersion(brainId: string, observed: FolderSyncAssetObservation): string {
  return encodeFolderSyncVersion({
    resource: 'asset',
    projectId: brainId,
    itemId: observed.assetId,
    contentRevision: observed.contentRevision,
    pathRevision: observed.pathRevision,
    deleted: observed.deleted,
  });
}

export function pathVersion(brainId: string, observed: FolderSyncPathObservation): string {
  return encodeFolderSyncVersion({
    resource: 'path',
    projectId: brainId,
    parentId: observed.parent.kind === 'folder' ? observed.parent.folderId : null,
    occupant:
      observed.occupant === null
        ? null
        : { kind: observed.occupant.kind, itemId: observed.occupant.itemId },
  });
}

export function referenceSetDigest(
  targetId: string,
  toPath: string,
  referrers: readonly string[],
): string {
  return folderSyncDigest({ targetId, toPath, referrers: [...new Set(referrers)].sort() });
}

export function referencesVersion(brainId: string, targetId: string, digest: string): string {
  return encodeFolderSyncVersion({ resource: 'references', projectId: brainId, targetId, digest });
}

export function namesSameDocument(storedPath: string, askedPath: string): boolean {
  const stored = foldCatalogName(storedPath);
  const asked = foldCatalogName(askedPath);
  const storedStem = wikiLinkStem(stored);
  const askedStem = wikiLinkStem(asked);
  return storedStem === askedStem && (storedStem === stored) === (askedStem === asked);
}

export function parentPathOf(path: string): string | undefined {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? undefined : path.slice(0, slash);
}

export function parentResourceOf(
  path: string,
  observed: FolderSyncPathObservation,
): FolderSyncParentResource {
  if (observed.parent.kind === 'folder')
    return { kind: 'folder', folderId: observed.parent.folderId };
  const parent = parentPathOf(path);
  return parent === undefined || observed.parent.kind === 'root'
    ? { kind: 'root' }
    : { kind: 'new_folder', path: parent };
}

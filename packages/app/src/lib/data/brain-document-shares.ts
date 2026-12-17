import {
  knownRows,
  type PublicApiOutputs,
  paginate,
  type UnknownVariant,
} from '@inkeep/openknowledge-core/public-api';
import { type QueryKey, queryOptions, type UseMutationOptions } from '@tanstack/react-query';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { resourceFamilyKey } from '@/lib/data/resource';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { readKey, type SettingsLayerScope } from '@/lib/data/settings-keys';
import { readPagesRestartingOnConflict } from '@/lib/data/settings-reads';
import type { SettingsWriteClients } from '@/lib/data/settings-write';
import { pageTitleOf } from '@/lib/listed-entry';
import { documentAccess } from '@/lib/share/share-reads';
import { compareTimes } from '@/lib/time';

type BrainScope = SettingsLayerScope<'project'>;
type ListedShare = PublicApiOutputs['brains']['documentShares']['list']['items'][number];

export type BrainDocumentShare = Exclude<ListedShare, UnknownVariant>;

export interface BrainDocumentShares {
  readonly items: readonly ListedShare[];
}

export interface SharedFile {
  readonly documentId: string;
  readonly grantEtag: string;
  readonly name: string;
  readonly path: string;
  readonly role: BrainDocumentShare['role'];
  readonly sharedBy: BrainDocumentShare['sharedBy'];
  readonly sharedAt: string;
}

export interface PersonWithSharedFiles {
  readonly person: Pick<BrainDocumentShare, 'kind' | 'user'>;
  readonly files: readonly SharedFile[];
}

export function brainDocumentSharesKey(scope: Pick<BrainScope, 'accountId' | 'brainId'>): QueryKey {
  return readKey(scope.accountId, ['brains', 'documentShares', 'list'], { brainId: scope.brainId });
}

export function brainDocumentSharesReadOptions(
  host: Pick<SettingsWriteClients, 'accountApi'>,
  scope: Pick<BrainScope, 'accountId' | 'brainId'>,
) {
  return queryOptions({
    queryKey: brainDocumentSharesKey(scope),
    queryFn: async ({ signal }): Promise<BrainDocumentShares> => {
      const { items } = await readPagesRestartingOnConflict(() =>
        paginate((input) => host.accountApi.brains.documentShares.list(input, { signal }), {
          brainId: scope.brainId,
        }),
      );
      return { items };
    },
    networkMode: 'offlineFirst',
    staleTime: 0,
    retry: retryTransientOnceWhileOnline,
  });
}

export function peopleWithSharedFiles(
  shares: readonly ListedShare[],
): readonly PersonWithSharedFiles[] {
  const people = new Map<
    string,
    { person: PersonWithSharedFiles['person']; files: SharedFile[] }
  >();
  const newestFirst = knownRows(shares).toSorted((left, right) =>
    compareTimes(right.sharedAt, left.sharedAt),
  );
  for (const share of newestFirst) {
    const entry = people.get(share.user.id) ?? {
      person: { kind: share.kind, user: share.user },
      files: [],
    };
    const { path } = share.document;
    entry.files.push({
      documentId: share.document.id,
      grantEtag: share.etag,
      name: pageTitleOf(path),
      path,
      role: share.role,
      sharedBy: share.sharedBy,
      sharedAt: share.sharedAt,
    });
    people.set(share.user.id, entry);
  }
  return [...people.values()];
}

export interface StopSharing {
  readonly userId: string;
  readonly documentId: string;
  readonly grantEtag: string;
}

export function stopSharingOptions(
  host: Pick<SettingsWriteClients, 'brainApi'>,
  scope: BrainScope,
): UseMutationOptions<void, Error, StopSharing> {
  const staleReads = [brainDocumentSharesKey(scope), resourceFamilyKey(documentAccess)];
  return {
    mutationKey: ['ok-brain-document-shares', 'stop-sharing', scope.accountId, scope.brainId],
    networkMode: 'offlineFirst',
    retry: false,
    meta: { staleReads, failureReads: () => staleReads },
    mutationFn: async ({ userId, documentId, grantEtag }, { client }) => {
      await host.brainApi(scope).brains.documents.access.remove({
        params: { brainId: scope.brainId, documentId, userId },
        query: { ifMatch: grantEtag },
      });
      await patchCachedReads<BrainDocumentShares>(
        client,
        brainDocumentSharesKey(scope),
        (shares) => ({
          ...shares,
          items: shares.items.filter(
            (share) =>
              share.kind === 'unknown' ||
              share.user.id !== userId ||
              share.document.id !== documentId ||
              share.etag !== grantEtag,
          ),
        }),
      );
    },
  };
}

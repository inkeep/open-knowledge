import { type PublicApiOutputs, paginate } from '@inkeep/openknowledge-core/public-api';
import { type QueryKey, queryOptions, type UseMutationOptions } from '@tanstack/react-query';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { resourceFamilyKey } from '@/lib/data/resource';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { readKey, type SettingsLayerScope } from '@/lib/data/settings-keys';
import { readPagesRestartingOnConflict } from '@/lib/data/settings-reads';
import type { SettingsWriteClients } from '@/lib/data/settings-write';
import { documentNameParts } from '@/lib/listed-entry';
import { documentAccess } from '@/lib/share/share-reads';
import { compareTimes } from '@/lib/time';

type BrainScope = SettingsLayerScope<'project'>;
export type BrainDocumentShare =
  PublicApiOutputs['brains']['documentShares']['list']['items'][number];

export interface BrainDocumentShares {
  readonly items: readonly BrainDocumentShare[];
}

export interface SharedFile {
  readonly documentId: string;
  readonly grantVersion: string;
  readonly name: string;
  readonly path: string;
  readonly role: BrainDocumentShare['role'];
  readonly sharedBy: BrainDocumentShare['sharedBy'];
  readonly sharedAt: string;
}

export interface PersonWithSharedFiles {
  readonly person: BrainDocumentShare['person'];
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
  shares: readonly BrainDocumentShare[],
): readonly PersonWithSharedFiles[] {
  const people = new Map<string, { person: BrainDocumentShare['person']; files: SharedFile[] }>();
  const newestFirst = shares.toSorted((left, right) => compareTimes(right.sharedAt, left.sharedAt));
  for (const share of newestFirst) {
    const entry = people.get(share.person.userId) ?? { person: share.person, files: [] };
    const { docName: path } = documentNameParts(share.document);
    entry.files.push({
      documentId: share.document.id,
      grantVersion: share.grantVersion,
      name: path.split('/').at(-1) ?? path,
      path,
      role: share.role,
      sharedBy: share.sharedBy,
      sharedAt: share.sharedAt,
    });
    people.set(share.person.userId, entry);
  }
  return [...people.values()];
}

export interface StopSharing {
  readonly userId: string;
  readonly documentId: string;
  readonly grantVersion: string;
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
    mutationFn: async ({ userId, documentId, grantVersion }, { client }) => {
      await host.brainApi(scope).brains.documents.access.remove({
        params: { brainId: scope.brainId, documentId, userId },
        query: { grantVersion },
      });
      await patchCachedReads<BrainDocumentShares>(
        client,
        brainDocumentSharesKey(scope),
        (shares) => ({
          ...shares,
          items: shares.items.filter(
            (share) =>
              share.person.userId !== userId ||
              share.document.id !== documentId ||
              share.grantVersion !== grantVersion,
          ),
        }),
      );
    },
  };
}

import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import {
  classifyPublicApiError,
  FOLDER_REVISIONS_MAX,
  type PublicApiClient,
  type PublicApiErrorClassification,
  type PublicApiInputs,
  type PublicApiOutputs,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import { knownAssetMediaKind } from '@inkeep/openknowledge-core/schemas/api';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { publicApiBrainId } from '@/lib/brain-capabilities';
import {
  type ListedDocumentName,
  type ListedDocumentPath,
  listedDocumentNamer,
} from '@/lib/listed-document-names';
import {
  pagesCarriedFromSetup,
  pendingBrainListEntries,
  withPagesCarriedFromSetup,
} from '@/lib/pending-brain-pages';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import { connectBrainPublicApi } from '@/lib/public-api-client';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { gatewayFailureGuidance, unreadableAnswerGuidance } from '@/lib/public-api-guidance';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
  DirectoryPageResult,
} from './file-tree-listing-source';
import { filesOrderOf } from './file-tree-order';
import { type FileEntry, isDocumentEntry, toFileEntries, uploadStateOf } from './file-tree-utils';

type ListedFile = Extract<
  PublicApiOutputs['brains']['files']['list'],
  { status: 200 }
>['body']['items'][number];

type FilesListQuery = NonNullable<PublicApiInputs['brains']['files']['list']['query']>;

function joinPath(directory: string, name: string): string {
  return directory === '' ? name : `${directory}/${name}`;
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function extensionOfName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function linkToFileEntry(path: string, item: Extract<ListedFile, { kind: 'symlink' }>): FileEntry {
  const base = {
    entryKey: `symlink:${item.id}`,
    size: 0,
    modified: item.updatedAt,
    link: { target: item.linkTarget, broken: item.resolved === null },
  };
  if (item.resolved?.kind === 'unknown')
    return {
      ...base,
      kind: 'asset',
      path,
      assetExt: '',
      mediaKind: null,
      referencedBy: [],
      link: { ...base.link, unsupported: true },
    };
  if (item.resolved?.kind === 'folder') return { kind: 'folder', path, hasChildren: true, ...base };
  if (item.resolved?.kind === 'document')
    return { kind: 'document', docName: path, docExt: '', ...base };
  return {
    kind: 'asset',
    path,
    assetExt: extensionOfName(leafOf(path)),
    mediaKind: storedAssetMediaKind({ assetClass: undefined, name: leafOf(path) }),
    referencedBy: [],
    ...base,
  };
}

function listedFileToFileEntry(
  directory: string,
  item: ListedFile,
  documentNameOf: (document: ListedDocumentPath) => ListedDocumentName,
): FileEntry {
  const name = leafOf(item.path);
  const path = joinPath(directory, name);
  switch (item.kind) {
    case 'symlink':
      return linkToFileEntry(path, item);
    case 'folder':
      return {
        kind: 'folder',
        entryKey: `folder:${item.id}`,
        path,
        size: 0,
        modified: item.updatedAt,
        hasChildren: item.hasChildren,
      };
    case 'document': {
      const { docName, docExt } = documentNameOf({ path, documentType: item.documentType });
      return {
        kind: 'document',
        entryKey: `doc:${item.id}`,
        docName,
        docExt,
        size: item.size,
        modified: item.updatedAt,
      };
    }
    case 'asset':
      return {
        kind: 'asset',
        entryKey: `asset:${item.id}`,
        path,
        assetExt: extensionOfName(name),
        mediaKind: knownAssetMediaKind(item.mediaKind),
        size: item.size,
        modified: item.updatedAt,
        referencedBy: [],
        ...(item.status === 'complete' ? {} : uploadStateOf(item.status)),
      };
  }
}

function listedFolderId(item: ListedFile): string | undefined {
  if (item.kind === 'folder') return item.id;
  if (item.kind === 'symlink' && item.resolved?.kind === 'folder') return item.resolved.folderId;
  return undefined;
}

function listedFilesToFileEntries(directory: string, items: readonly ListedFile[]): FileEntry[] {
  const documentNameOf = listedDocumentNamer(
    items.flatMap((item) =>
      item.kind === 'document'
        ? [{ path: joinPath(directory, leafOf(item.path)), documentType: item.documentType }]
        : [],
    ),
  );
  return items.map((item) => listedFileToFileEntry(directory, item, documentNameOf));
}

function classifiedFailure(error: unknown, procedure: string): PublicApiErrorClassification {
  const failure = classifyPublicApiError(error);
  if (failure.kind === 'malformed-response') {
    warnUnreadablePublicApiResponse(
      'file-tree',
      procedure,
      failure.status ?? null,
      publicApiResponseIssueFields(error),
    );
  }
  return failure;
}

function answeredMissing(failure: PublicApiErrorClassification): boolean {
  return failure.kind === 'not-found' || failure.status === 404;
}

function answeredNothing(failure: PublicApiErrorClassification): boolean {
  return (
    failure.source === 'transport' ||
    (failure.kind === 'internal' && (failure.source === 'client' || failure.source === 'unknown'))
  );
}

function errorMessage(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object' || !('message' in error)) return undefined;
  return typeof error.message === 'string' && error.message.trim() !== ''
    ? error.message
    : undefined;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
}

function brainIdUnknown() {
  return { kind: 'network-error', cause: new BrainApiUnavailableError('no-project-id') } as const;
}

async function pendingBrainPage(
  brainId: string,
  request: DirectoryPageRequest,
): Promise<DirectoryPageResult> {
  let entries: FileEntry[];
  try {
    entries = request.path === '' ? toFileEntries(await pendingBrainListEntries(brainId)) : [];
  } catch (cause) {
    return { kind: 'http-error', title: request.messages.fallbackErrorTitle, cause };
  }
  return {
    kind: 'page',
    page: { entries, nextCursor: null, revision: null },
  };
}

interface RootListing {
  readonly query: FilesListQuery;
  readonly etag: string | undefined;
  readonly revision: string | null;
}

interface ListedFolders {
  readonly brainId: string;
  readonly folderIds: Map<string, string>;
  root: RootListing | undefined;
}

function answeredFolderGone(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  return (
    failure.source === 'api' &&
    failure.code === 'NOT_FOUND' &&
    failure.defined &&
    typeof failure.data === 'object' &&
    failure.data !== null &&
    'resource' in failure.data &&
    failure.data.resource === 'folder'
  );
}

async function folderIdAt(
  connected: PublicApiClient,
  brainId: string,
  path: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    return (await connected.brains.folders.lookup({ brainId, path }, { signal })).id;
  } catch (error) {
    if (answeredFolderGone(error)) return null;
    throw error;
  }
}

export function createNamespaceListingSource(
  connect: () => Promise<PublicApiClient | undefined> = () =>
    connectBrainPublicApi({ validation: 'full' }),
  brainId: () => string | null = publicApiBrainId,
): DirectoryListingSource {
  let client: Promise<PublicApiClient | undefined> | undefined;
  let listed: ListedFolders | undefined;
  let unrevisedRootAnswers = 0;
  const changedRoot = () => {
    unrevisedRootAnswers += 1;
    return `unrevised-${unrevisedRootAnswers}`;
  };
  const api = () => {
    client ??= connect().catch((error: unknown) => {
      client = undefined;
      throw error;
    });
    return client;
  };
  const listedFolders = (id: string): ListedFolders => {
    if (listed?.brainId !== id) listed = { brainId: id, folderIds: new Map(), root: undefined };
    return listed;
  };

  const rootRevision = async (
    connected: PublicApiClient,
    id: string,
    root: RootListing,
    signal: AbortSignal,
  ): Promise<string> => {
    const answer = await connected.brains.files.list(
      {
        params: { brainId: id },
        query: { ...root.query, limit: 1 },
        headers: root.etag === undefined ? {} : { 'if-none-match': root.etag },
      },
      { signal },
    );
    if (answer.status === 304) return root.revision ?? changedRoot();
    listedFolders(id).root = {
      query: root.query,
      etag: answer.headers.etag,
      revision: answer.body.folderRevision,
    };
    return answer.body.folderRevision ?? changedRoot();
  };

  return {
    async listPage(request) {
      const pendingBrain = presentedPendingBrain();
      if (pendingBrain !== null) return pendingBrainPage(pendingBrain, request);
      const id = brainId();
      if (id === null) return brainIdUnknown();
      const folders = listedFolders(id);
      const missing = (): DirectoryPageResult => {
        if (
          request.folderId !== undefined &&
          folders.folderIds.get(request.path) === request.folderId
        )
          folders.folderIds.delete(request.path);
        return { kind: 'missing' };
      };
      let procedure = 'brains.files.list';
      const carried =
        request.path === '' && request.cursor === undefined ? pagesCarriedFromSetup() : undefined;
      try {
        const connected = await api();
        if (connected === undefined) return { kind: 'unsupported' };
        const query: FilesListQuery = {
          ...(request.folderId !== undefined
            ? { folderId: request.folderId }
            : request.path === ''
              ? {}
              : { folderPath: request.path }),
          ...filesOrderOf(request.sort),
        };
        const answer = await connected.brains.files.list(
          {
            params: { brainId: id },
            query: {
              ...query,
              limit: request.limit,
              ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
            },
            headers: {},
          },
          { signal: request.signal },
        );
        if (answer.status === 304)
          return { kind: 'http-error', title: request.messages.fallbackErrorTitle };
        const page = answer.body;
        request.signal.throwIfAborted();
        if (request.folderId !== undefined) {
          if (page.items.some((item) => item.path !== joinPath(request.path, leafOf(item.path))))
            return missing();
          if (page.items.length === 0) {
            procedure = 'brains.folders.get';
            const folder = await connected.brains.folders.get(
              { brainId: id, folderId: request.folderId },
              { signal: request.signal },
            );
            request.signal.throwIfAborted();
            if (folder.path !== request.path) return missing();
          }
          folders.folderIds.set(request.path, request.folderId);
        }
        for (const item of page.items) {
          const folderId = listedFolderId(item);
          if (folderId !== undefined)
            folders.folderIds.set(joinPath(request.path, leafOf(item.path)), folderId);
        }
        if (request.path === '' && request.cursor === undefined)
          folders.root = { query, etag: answer.headers.etag, revision: page.folderRevision };
        const listedEntries = listedFilesToFileEntries(request.path, page.items);
        const entries =
          carried === undefined
            ? listedEntries
            : withPagesCarriedFromSetup(listedEntries, toFileEntries(await carried), (entry) =>
                isDocumentEntry(entry) ? entry.docName : null,
              );
        return {
          kind: 'page',
          page: {
            entries: [...entries],
            nextCursor: page.nextCursor,
            revision: page.folderRevision,
          },
        };
      } catch (error) {
        if (isAbort(error, request.signal)) throw error;
        const failure = classifiedFailure(error, procedure);
        const refused = failure.source === 'api' || failure.source === 'client';
        if (
          procedure === 'brains.files.list' &&
          refused &&
          (failure.kind === 'precondition-failed' ||
            (failure.kind === 'invalid-request' && request.cursor))
        )
          return { kind: 'stale' };
        if (answeredMissing(failure) && request.path !== '') return missing();
        if (answeredNothing(failure)) return { kind: 'network-error', cause: error };
        return {
          kind: 'http-error',
          title:
            failure.source === 'response'
              ? unreadableAnswerGuidance()
              : failure.source === 'gateway'
                ? gatewayFailureGuidance()
                : (errorMessage(error) ?? request.messages.fallbackErrorTitle),
          cause: error,
        };
      }
    },
    async readRevisions(paths, signal) {
      if (presentedPendingBrain() !== null) return { kind: 'unsupported' };
      const id = brainId();
      if (id === null) return brainIdUnknown();
      const folders = listedFolders(id);
      const revisions = new Map<string, string | null>();
      const pathsByFolder = new Map<string, string[]>();
      const byFolder = (path: string, folderId: string) => {
        const shared = pathsByFolder.get(folderId);
        if (shared === undefined) pathsByFolder.set(folderId, [path]);
        else shared.push(path);
      };
      const unseen: string[] = [];
      for (const path of paths) {
        if (path === '') continue;
        const folderId = folders.folderIds.get(path);
        if (folderId === undefined) unseen.push(path);
        else byFolder(path, folderId);
      }
      let procedure = 'brains.folders.revisions.get';
      try {
        const connected = await api();
        if (connected === undefined) return { kind: 'unsupported' };
        if (paths.includes('') && folders.root !== undefined) {
          procedure = 'brains.files.list';
          revisions.set('', await rootRevision(connected, id, folders.root, signal));
        }
        procedure = 'brains.folders.lookup';
        const learned = await Promise.all(
          unseen.map(
            async (path) => [path, await folderIdAt(connected, id, path, signal)] as const,
          ),
        );
        for (const [path, folderId] of learned) {
          if (folderId === null) {
            revisions.set(path, null);
            continue;
          }
          folders.folderIds.set(path, folderId);
          byFolder(path, folderId);
        }
        procedure = 'brains.folders.revisions.get';
        const folderIds = [...pathsByFolder.keys()];
        for (let offset = 0; offset < folderIds.length; offset += FOLDER_REVISIONS_MAX) {
          const result = await connected.brains.folders.revisions.get(
            { brainId: id, folderIds: folderIds.slice(offset, offset + FOLDER_REVISIONS_MAX) },
            { signal },
          );
          for (const folder of result.items)
            for (const path of pathsByFolder.get(folder.folderId) ?? [])
              revisions.set(path, folder.revision);
        }
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        const failure = classifiedFailure(error, procedure);
        if (answeredMissing(failure)) return { kind: 'unsupported' };
        if (answeredNothing(failure)) return { kind: 'network-error', cause: error };
        return {
          kind: 'http-error',
          title:
            failure.source === 'gateway'
              ? gatewayFailureGuidance()
              : String(failure.code ?? failure.status ?? failure.kind),
          cause: error,
        };
      }
      return { kind: 'revisions', revisions };
    },
  };
}

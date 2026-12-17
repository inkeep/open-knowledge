import type { KnownFileListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { implement } from '@orpc/server';
import {
  CursorMismatchError,
  createFileListing,
  DownloadLinkRefusedError,
  type FileItemOptions,
  type FileListItem,
  type FileListingFolder,
  fileItemsOf,
  InvalidListingCursorError,
  ListingChangedError,
  type ReadListingRevision,
} from '../file-listing.ts';
import {
  DirectoryNotFoundError,
  type NamespaceRepository,
  type StoredFileRow,
} from '../storage/providers.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainHandlerOptions,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import { type BrainCallSemanticsOptions, callSemanticsOf } from './family.ts';
import { publicApiOperations } from './host.ts';
import { localV1Routes } from './local-v1-routes.ts';

export interface BrainNamespacePublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions,
    BrainCallSemanticsOptions {
  readonly files?: {
    readonly namespace: NamespaceRepository;
    readonly items: FileItemOptions;
    readonly revision?: ReadListingRevision;
  };
}

export function createBrainNamespacePublicApi(options: BrainNamespacePublicApiOptions) {
  const authorized = brainAuthorization(options);
  const files = options.files;
  if (files === undefined) return undefined;
  const listing = createFileListing({
    ...files.items,
    namespace: files.namespace,
    ...(files.revision === undefined ? {} : { revision: files.revision }),
  });
  const inBrain = (entry: FileListItem): KnownFileListEntry => ({
    ...entry,
    brainId: options.projectId,
  });
  const itemOf = async (row: StoredFileRow | undefined) =>
    row === undefined ? undefined : (await fileItemsOf(files.items, [row], false))[0];
  const reader = implement(localV1Routes.files.contract).$context<BrainRequestContext>();
  const readApi = reader
    .use(authorized)
    .use(brainOwnership(options, { resource: 'brain' }))
    .use(callSemanticsOf(options));
  const filesRouter = reader.router({
    brains: {
      files: {
        list: readApi.brains.files.list.handler(async ({ input, errors }) => {
          const { query } = input;
          if (query.folderId !== undefined && query.folderPath !== undefined)
            throw errors.BAD_REQUEST({ message: 'Send folderId or folderPath, not both.' });
          const folder: FileListingFolder =
            query.folderId !== undefined
              ? { id: query.folderId }
              : query.folderPath !== undefined && query.folderPath !== ''
                ? { path: query.folderPath }
                : null;
          const ifNoneMatch = [input.headers?.['if-none-match']].flat().find((value) => !!value);
          try {
            const answer = await listing.list({
              kinds: query.kind,
              folder,
              recursive: query.recursive,
              sortBy: query.sortBy,
              sortOrder: query.sortOrder,
              group: query.group,
              nameOrder: query.nameOrder,
              cursor: query.cursor,
              limit: query.limit,
              includeTotalCount: query.includeTotalCount ?? false,
              includeDownloadLink: query.includeDownloadLink ?? false,
              ifNoneMatch,
            });
            if (answer.kind === 'unchanged')
              return { status: 304 as const, headers: { etag: answer.etag } };
            return {
              status: 200 as const,
              headers: answer.etag === undefined ? {} : { etag: answer.etag },
              body: { ...answer.page, items: answer.page.items.map(inBrain) },
            };
          } catch (error) {
            if (error instanceof ListingChangedError)
              throw errors.LISTING_CHANGED({ message: error.message });
            if (error instanceof CursorMismatchError)
              throw errors.CURSOR_MISMATCH({ message: error.message });
            if (error instanceof InvalidListingCursorError)
              throw errors.BAD_REQUEST({ message: error.message });
            if (error instanceof DownloadLinkRefusedError)
              throw errors.ASSET_LINK_UNAVAILABLE({ message: error.message, cause: error.reason });
            if (error instanceof DirectoryNotFoundError)
              throw errors.NOT_FOUND({ message: 'Folder not found', data: { resource: 'folder' } });
            throw error;
          }
        }),
      },
      folders: {
        get: readApi.brains.folders.get.handler(async ({ input, errors }) => {
          const item = await itemOf(await files.namespace.fileById('folder', input.folderId));
          if (item?.kind !== 'folder')
            throw errors.NOT_FOUND({ message: 'Folder not found', data: { resource: 'folder' } });
          return { ...item, brainId: options.projectId };
        }),
        lookup: readApi.brains.folders.lookup.handler(async ({ input, errors }) => {
          const item = await itemOf(await files.namespace.fileAtPath('folder', input.path));
          if (item?.kind !== 'folder')
            throw errors.NOT_FOUND({ message: 'Folder not found', data: { resource: 'folder' } });
          return { ...item, brainId: options.projectId };
        }),
        revisions: {
          get: readApi.brains.folders.revisions.get.handler(async ({ input }) => {
            const { revisions } = await files.namespace.readRevisions(input.folderIds);
            return {
              items: input.folderIds.map((folderId, index) => {
                const revision = revisions[index] ?? null;
                return { folderId, revision: revision === null ? null : String(revision) };
              }),
            };
          }),
        },
      },
      symlinks: {
        get: readApi.brains.symlinks.get.handler(async ({ input, errors }) => {
          const item = await itemOf(await files.namespace.fileById('symlink', input.symlinkId));
          if (item?.kind !== 'symlink')
            throw errors.NOT_FOUND({ message: 'Link not found', data: { resource: 'symlink' } });
          return { ...item, brainId: options.projectId };
        }),
      },
    },
  });
  const handler = createBrainPublicApiHandler(
    filesRouter,
    authorized,
    brainHandlerOptions(options),
  );
  return publicApiOperations(handler);
}

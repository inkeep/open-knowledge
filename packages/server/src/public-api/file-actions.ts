import { publicTrashEntry, type RenamePathSuccess } from '@inkeep/openknowledge-core';
import { BRAIN_FULL_AGENT_MESSAGE } from '@inkeep/openknowledge-core/cloud-constants';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { causeError } from '@inkeep/openknowledge-core/public-api';
import type {
  KnownFileEntry,
  KnownFileReference,
  KnownLinkReport,
} from '@inkeep/openknowledge-core/schemas/api';
import { implement, ORPCError } from '@orpc/server';
import { ifMatchSatisfied } from '../asset-conditional.ts';
import type { BrainApplication } from '../brain-application.ts';
import { CommittedChangeError, operationProblem } from '../brain-operation-error.ts';
import {
  checkDocumentMove,
  createBrainFolder,
  deleteBrainSymlink,
  duplicateBrainPath,
  linkedDocumentIdsOf,
  moveBrainPath,
  type PageWrite,
} from '../brain-pages/index.ts';
import {
  type BrainLocalTrash,
  deleteBrainPathPermanently,
  deleteBrainPathThroughJournal,
} from '../brain-trash.ts';
import { documentSettlingRefusal } from '../brain-work-budget.ts';
import type { DocumentItemReader } from '../document-listing.ts';
import { type FileItemOptions, fileItemsOf } from '../file-listing.ts';
import {
  admitFolderSyncPathRequest,
  type FolderSyncPathAdmission,
} from '../folder-sync/refusal.ts';
import { classifyOperationError } from '../operation-tracing.ts';
import { getLogger } from '../runtime-logger.ts';
import { type DocId, parseDocId } from '../storage/doc-id.ts';
import type {
  AssetRecordDeleteRequest,
  CatalogTrash,
  DocumentMutationCondition,
  NamespaceRepository,
  StoredFileKind,
  StoredFileRow,
} from '../storage/providers.ts';
import { documentEtag } from '../version-hash.ts';
import { inboundRequestId } from './boundary.ts';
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
import { refusedBeforeWriting } from './document-edits.ts';
import { type BrainCallSemanticsOptions, callSemanticsOf } from './family.ts';
import { enforceIfMatch, ifMatchFailed, ifMatchHeader, withoutRetryAfter } from './handler.ts';
import { publicApiOperations } from './host.ts';
import { createKeyedChanges, type KeyedChanges } from './keyed-changes.ts';
import { runKeyedOperation } from './keyed-operation.ts';
import { localV1Routes } from './local-v1-routes.ts';
import {
  brainBusyRefusal,
  creatorWriterId,
  type OperationContext,
  pageWrite,
  runOperation,
} from './operations.ts';

export interface BrainFileActionsPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions,
    BrainCallSemanticsOptions {
  readonly application?: BrainApplication;
  readonly files?: {
    readonly namespace: NamespaceRepository;
    readonly items: FileItemOptions;
  };
  readonly documentItem?: DocumentItemReader;
  readonly localTrash?: BrainLocalTrash;
  readonly catalogTrash?: CatalogTrash;
  readonly folderSync?: FolderSyncPathAdmission;
  readonly keyedChanges?: KeyedChanges;
}

type ItemKind = 'document' | StoredFileKind;

const log = getLogger('public-api.file-actions');

const NOT_FOUND = {
  document: { message: 'Document not found', data: { resource: 'document' } },
  folder: { message: 'Folder not found', data: { resource: 'folder' } },
  asset: { message: 'Asset not found', data: { resource: 'asset' } },
  symlink: { message: 'Link not found', data: { resource: 'symlink' } },
} as const;

type NotFoundFactory<Kind extends ItemKind> = (options: (typeof NOT_FOUND)[Kind]) => unknown;

const PATH_KIND = { document: 'file', folder: 'folder', asset: 'asset' } as const;

const MOVED_KINDS: ReadonlySet<StoredFileRow['kind']> = new Set(['document', 'asset', 'folder']);

function assertFileMatch(signal: AbortSignal | undefined, etag?: string): void {
  if (!ifMatchSatisfied(ifMatchHeader(signal), etag, true))
    throw refusedBeforeWriting(ifMatchFailed());
}

function assetCondition(signal: AbortSignal | undefined) {
  return ifMatchHeader(signal) === null
    ? {}
    : { assertEtag: (etag: string) => assertFileMatch(signal, etag) };
}

function assertDocumentSaved(
  result: Awaited<ReturnType<BrainApplication['settleDocumentWrites']>>,
): void {
  if (result === 'capacity')
    throw causeError('STORAGE_FULL', {
      message: BRAIN_FULL_AGENT_MESSAGE,
      data: { committed: false },
    });
  if (result === 'failed')
    throw withoutRetryAfter(
      causeError('STORAGE_ERROR', {
        message: 'The server cannot save this document. Contact the brain administrator.',
        data: { committed: false },
      }),
    );
  if (result === 'busy') throw refusedBeforeWriting(brainBusyRefusal(documentSettlingRefusal()));
}

function documentConditionOf(
  brain: BrainApplication,
  signal: AbortSignal | undefined,
  id: DocId,
  path: DocumentPath,
): DocumentMutationCondition {
  const assertContent = (content: string) => assertFileMatch(signal, documentEtag(id, content));
  return {
    assertContent,
    assertCurrent: async () => {
      const read = await brain.documentReadService.readDoc(path);
      if (!read.ok) throw operationProblem(404, 'document-not-found', 'Document not found.');
      assertContent(read.content);
    },
  };
}

export function createBrainFileActionsPublicApi(options: BrainFileActionsPublicApiOptions) {
  const authorized = brainAuthorization(options);
  const keyedChanges = options.keyedChanges ?? createKeyedChanges();
  const application = (): BrainApplication => {
    if (options.application === undefined)
      throw operationProblem(501, 'not-implemented', 'This server does not change files.');
    return options.application;
  };
  const files = () => {
    if (options.files === undefined)
      throw operationProblem(501, 'not-implemented', 'This server does not keep file IDs.');
    return options.files;
  };
  const write = (context: OperationContext, summary?: string): PageWrite =>
    pageWrite(application(), context, summary);

  const itemsOf = async (rows: readonly StoredFileRow[]) =>
    (await fileItemsOf(files().items, rows, false)).map(
      (item): KnownFileEntry => ({ ...item, brainId: options.projectId }),
    );
  const itemOf = async <Kind extends KnownFileEntry['kind']>(
    kind: Kind,
    row: StoredFileRow | undefined,
  ): Promise<Extract<KnownFileEntry, { kind: Kind }> | undefined> => {
    if (row?.kind !== kind) return undefined;
    const [item] = await itemsOf([row]);
    return item?.kind === kind ? (item as Extract<KnownFileEntry, { kind: Kind }>) : undefined;
  };
  const rowById = (kind: StoredFileKind, id: string) => files().namespace.fileById(kind, id);
  const subtreeRows = async (folderId: string) =>
    (await files().namespace.listFiles({ folder: { id: folderId }, recursive: true })).rows;

  const documentItem = async (path: DocumentPath) => {
    const read = options.documentItem;
    if (read === undefined)
      throw operationProblem(501, 'not-implemented', 'This server does not read documents by ID.');
    const item = await read(path);
    return item === undefined ? undefined : { ...item, brainId: options.projectId };
  };
  const documentOfId = async (
    documentId: string,
    change?: { signal: AbortSignal | undefined; moveTo?: string },
  ) => {
    const brain = application();
    const id = parseDocId(documentId);
    const signal = change?.signal;
    const tag = ifMatchHeader(signal);
    const conditional = tag !== null && tag !== '*';
    if (conditional) {
      const from = brain.docRegistry.pathForId(id);
      if (from === undefined) return undefined;
      const move =
        change?.moveTo === undefined ? undefined : checkDocumentMove(brain, from, change.moveTo);
      if (move !== 'unchanged')
        assertDocumentSaved(
          move === 'storage-full' ? 'capacity' : await brain.settleDocumentWrites(id),
        );
    }
    const path = brain.docRegistry.pathForId(id);
    if (path === undefined) return undefined;
    const item = await documentItem(path);
    if (item?.id !== id) return undefined;
    const condition = conditional ? documentConditionOf(brain, signal, id, path) : undefined;
    return { path: item.path, item, condition };
  };

  const linkReportOf = async (moved: RenamePathSuccess): Promise<KnownLinkReport> => {
    const ids = linkedDocumentIdsOf(moved);
    const registry = application().docRegistry;
    const currentPath = (reported: string) => {
      const id = ids.get(reported);
      return id === undefined ? storedDocumentPath(reported) : registry.pathForId(parseDocId(id));
    };
    const documentsOf = (reported: readonly string[]) =>
      Promise.all(
        reported.map((name) => {
          const path = currentPath(name);
          return path === undefined ? undefined : documentItem(path);
        }),
      );
    const rewritten = await documentsOf(moved.rewrittenDocs.map(({ path }) => path));
    const skipped = await documentsOf(moved.skippedDocs.map(({ path }) => path));
    return {
      rewritten: moved.rewrittenDocs.flatMap(({ rewrites }, at) => {
        const document = rewritten[at];
        return document === undefined ? [] : [{ document, rewrites }];
      }),
      skipped: moved.skippedDocs.flatMap(({ reason }, at) => {
        const document = skipped[at];
        return document === undefined ? [] : [{ document, reason }];
      }),
      incomplete:
        moved.linksNotRewritten === null ? null : { reason: moved.linksNotRewritten.reason },
    };
  };

  const trashEntryOf = async (trashEntryId: string | null) => {
    if (trashEntryId === null || options.catalogTrash === undefined) return null;
    const entry = (await options.catalogTrash.list()).find(({ id }) => id === trashEntryId);
    return entry === undefined ? null : publicTrashEntry(entry);
  };

  const refused = <Kind extends ItemKind, T>(
    kind: Kind,
    notFound: NotFoundFactory<Kind>,
    errors: Parameters<typeof runOperation>[0],
    run: () => Promise<T>,
    requestId?: string,
  ): Promise<T> =>
    runOperation(errors, run, requestId).catch((error: unknown) => {
      if (error instanceof ORPCError && error.code === 'NOT_FOUND') throw notFound(NOT_FOUND[kind]);
      throw error;
    });

  const answered = <T>(
    operation: string,
    errors: Parameters<typeof runOperation>[0],
    answer: () => Promise<T>,
  ): Promise<T> =>
    runOperation(errors, () =>
      answer().catch((error: unknown) => {
        log.error(
          {
            event: 'file-action.answer-failed',
            operation,
            error_kind: classifyOperationError(error),
          },
          'A file action landed but its answer could not be built',
        );
        throw new CommittedChangeError(error, 'answer', {});
      }),
    );

  const removeTarget = (
    context: OperationContext,
    target: {
      readonly kind: 'file' | 'folder' | 'asset';
      readonly path: string;
      readonly expectedId: string;
      readonly documentCondition?: DocumentMutationCondition;
      readonly beforeDelete?: AssetRecordDeleteRequest['beforeDelete'];
    },
    permanent: boolean,
  ) => {
    const input = { ...target, ...(permanent ? { permanent: true as const } : {}) };
    const local = options.localTrash;
    const journal = local?.byteJournal;
    return local === undefined || journal === undefined
      ? deleteBrainPathPermanently(write(context), input, local)
      : deleteBrainPathThroughJournal(write(context), input, local, journal);
  };

  const keyed = <T>(
    operation: string,
    context: OperationContext,
    input: Readonly<Record<string, unknown>> & { readonly idempotencyKey?: string | undefined },
    errors: Parameters<typeof runKeyedOperation>[2],
    apply: () => Promise<T>,
  ) => {
    const ifMatch = context.request.headers.get('if-match');
    const request = ifMatch === null ? input : { ...input, ifMatch };
    return runKeyedOperation(keyedChanges, { operation, input: request, context }, errors, apply);
  };

  const os = implement(localV1Routes.fileActions.contract).$context<BrainRequestContext>();
  const api = os
    .use(authorized)
    .use(brainOwnership(options, { resource: 'brain' }))
    .use(callSemanticsOf(options));

  const router = os.router({
    brains: {
      documents: {
        move: api.brains.documents.move.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const { params, body } = input;
          return keyed(
            'brains_documents_move',
            context,
            { ...params, ...body },
            errors,
            async () => {
              const moved = await refused(
                'document',
                errors.NOT_FOUND,
                errors,
                async () => {
                  const found = await documentOfId(params.documentId, {
                    moveTo: body.path,
                    signal,
                  });
                  if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.document);
                  return moveBrainPath(write(context, body.summary), {
                    kind: PATH_KIND.document,
                    fromPath: found.path,
                    toPath: body.path,
                    expectedId: params.documentId,
                    ...(found.condition && { documentCondition: found.condition }),
                  });
                },
                inboundRequestId(context.request),
              );
              return answered('brains_documents_move', errors, async () => {
                const after = await documentOfId(params.documentId);
                if (after === undefined)
                  throw new Error(`The moved document ${params.documentId} has no document item`);
                return { document: after.item, links: await linkReportOf(moved) };
              });
            },
          );
        }),
        duplicate: api.brains.documents.duplicate.handler(
          async ({ input, errors, context, signal }) => {
            await admitFolderSyncPathRequest(options.folderSync, context);
            const { params, body } = input;
            return keyed(
              'brains_documents_duplicate',
              context,
              { ...params, ...body },
              errors,
              async () => {
                const found = await documentOfId(params.documentId);
                if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.document);
                const copied = await refused('document', errors.NOT_FOUND, errors, () => {
                  const page = write(context, body?.summary);
                  return duplicateBrainPath(page, {
                    kind: PATH_KIND.document,
                    path: found.path,
                    suppliedWriterId: creatorWriterId(context, page.attribution.session),
                    expectedDocId: params.documentId,
                    ...(ifMatchHeader(signal) !== null && {
                      assertContent: (content) =>
                        assertFileMatch(signal, documentEtag(params.documentId, content)),
                    }),
                  });
                });
                return answered('brains_documents_duplicate', errors, async () => {
                  const [docName] = copied.duplicatedDocNames;
                  const document = docName === undefined ? undefined : await documentItem(docName);
                  if (document === undefined)
                    throw new Error(`The copy of ${found.path} has no document item`);
                  return document;
                });
              },
            );
          },
        ),
        delete: api.brains.documents.delete.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const found = await documentOfId(input.params.documentId, { signal });
          if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.document);
          const deleted = await refused('document', errors.NOT_FOUND, errors, () =>
            removeTarget(
              context,
              {
                kind: PATH_KIND.document,
                path: found.path,
                expectedId: input.params.documentId,
                ...(found.condition && { documentCondition: found.condition }),
              },
              input.query?.permanent === true,
            ),
          );
          return answered('brains_documents_delete', errors, async () => ({
            document: found.item,
            trashEntry: await trashEntryOf(deleted.trashEntryId),
          }));
        }),
      },
      folders: {
        create: api.brains.folders.create.handler(async ({ input, errors, context }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const { params, body } = input;
          return keyed(
            'brains_folders_create',
            context,
            { ...params, ...body },
            errors,
            async () => {
              const created = await runOperation(errors, () =>
                createBrainFolder(write(context, body.summary), body.path),
              );
              return answered('brains_folders_create', errors, async () => {
                const folder = await itemOf(
                  'folder',
                  await files().namespace.fileAtPath('folder', created.path),
                );
                if (folder === undefined)
                  throw new Error(`The new folder ${created.path} has no folder item`);
                return folder;
              });
            },
          );
        }),
        move: api.brains.folders.move.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const { params, body } = input;
          const includeMoved = input.query?.includeMoved === true;
          return keyed(
            'brains_folders_move',
            context,
            { ...params, ...body, includeMoved },
            errors,
            async () => {
              const found = await rowById('folder', params.folderId);
              if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.folder);
              const before = includeMoved ? await subtreeRows(params.folderId) : [];
              const moved = await refused(
                'folder',
                errors.NOT_FOUND,
                errors,
                () =>
                  moveBrainPath(write(context, body.summary), {
                    kind: PATH_KIND.folder,
                    fromPath: found.path,
                    toPath: body.path,
                    expectedId: params.folderId,
                    assertFolder: () => assertFileMatch(signal),
                  }),
                inboundRequestId(context.request),
              );
              return answered('brains_folders_move', errors, async () => {
                const folder = await itemOf('folder', await rowById('folder', params.folderId));
                if (folder === undefined)
                  throw new Error(`The moved folder ${params.folderId} has no folder item`);
                const links = await linkReportOf(moved);
                if (!includeMoved) return { folder, links };
                const fromPaths = new Map(before.map((row) => [`${row.kind}:${row.id}`, row.path]));
                const after = (await subtreeRows(params.folderId)).filter(
                  (row) => MOVED_KINDS.has(row.kind) && fromPaths.has(`${row.kind}:${row.id}`),
                );
                const items = await itemsOf(after);
                return {
                  folder,
                  links,
                  moved: items.flatMap((file) => {
                    const fromPath = fromPaths.get(`${file.kind}:${file.id}`);
                    return fromPath === undefined || file.kind === 'symlink'
                      ? []
                      : [{ fromPath, file }];
                  }),
                };
              });
            },
          );
        }),
        duplicate: api.brains.folders.duplicate.handler(
          async ({ input, errors, context, signal }) => {
            await admitFolderSyncPathRequest(options.folderSync, context);
            const { params, body } = input;
            const includeCreated = input.query?.includeCreated === true;
            return keyed(
              'brains_folders_duplicate',
              context,
              { ...params, ...body, includeCreated },
              errors,
              async () => {
                const found = await rowById('folder', params.folderId);
                if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.folder);
                const copied = await refused('folder', errors.NOT_FOUND, errors, () => {
                  const page = write(context, body?.summary);
                  return duplicateBrainPath(page, {
                    kind: PATH_KIND.folder,
                    path: found.path,
                    assertFolder: () => assertFileMatch(signal),
                    suppliedWriterId: creatorWriterId(context, page.attribution.session),
                  });
                });
                return answered('brains_folders_duplicate', errors, async () => {
                  const copy = await files().namespace.fileAtPath('folder', copied.path);
                  const folder = await itemOf('folder', copy);
                  if (copy === undefined || folder === undefined)
                    throw new Error(`The copy of ${found.path} has no folder item`);
                  if (!includeCreated) return { folder };
                  return { folder, created: await itemsOf(await subtreeRows(copy.id)) };
                });
              },
            );
          },
        ),
        delete: api.brains.folders.delete.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const { folderId } = input.params;
          const found = await rowById('folder', folderId);
          const folder = await itemOf('folder', found);
          if (found === undefined || folder === undefined) throw errors.NOT_FOUND(NOT_FOUND.folder);
          enforceIfMatch(signal);
          const held = input.query?.includeDeleted === true ? await subtreeRows(folderId) : null;
          const deleted = await refused('folder', errors.NOT_FOUND, errors, () =>
            removeTarget(
              context,
              { kind: PATH_KIND.folder, path: found.path, expectedId: folderId },
              input.query?.permanent === true,
            ),
          );
          return answered('brains_folders_delete', errors, async () => {
            const trashEntry = await trashEntryOf(deleted.trashEntryId);
            if (held === null) return { folder, trashEntry };
            return { folder, trashEntry, deleted: held.flatMap(referenceOf) };
          });
        }),
      },
      assets: {
        move: api.brains.assets.move.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const { params, body } = input;
          return keyed('brains_assets_move', context, { ...params, ...body }, errors, async () => {
            const found = await rowById('asset', params.assetId);
            if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.asset);
            const moved = await refused(
              'asset',
              errors.NOT_FOUND,
              errors,
              () =>
                moveBrainPath(write(context, body.summary), {
                  kind: PATH_KIND.asset,
                  fromPath: found.path,
                  toPath: body.path,
                  expectedId: params.assetId,
                  ...assetCondition(signal),
                }),
              inboundRequestId(context.request),
            );
            return answered('brains_assets_move', errors, async () => {
              const asset = await itemOf('asset', await rowById('asset', params.assetId));
              if (asset === undefined)
                throw new Error(`The moved asset ${params.assetId} has no asset item`);
              return { asset, links: await linkReportOf(moved) };
            });
          });
        }),
        duplicate: api.brains.assets.duplicate.handler(
          async ({ input, errors, context, signal }) => {
            await admitFolderSyncPathRequest(options.folderSync, context);
            const { params, body } = input;
            return keyed(
              'brains_assets_duplicate',
              context,
              { ...params, ...body },
              errors,
              async () => {
                const found = await rowById('asset', params.assetId);
                if (found === undefined) throw errors.NOT_FOUND(NOT_FOUND.asset);
                const copied = await refused('asset', errors.NOT_FOUND, errors, () => {
                  const page = write(context, body?.summary);
                  return duplicateBrainPath(page, {
                    kind: PATH_KIND.asset,
                    path: found.path,
                    suppliedWriterId: creatorWriterId(context, page.attribution.session),
                    expectedAssetId: params.assetId,
                    ...assetCondition(signal),
                  });
                });
                return answered('brains_assets_duplicate', errors, async () => {
                  const asset = await itemOf(
                    'asset',
                    await files().namespace.fileAtPath('asset', copied.path),
                  );
                  if (asset === undefined)
                    throw new Error(`The copy of ${found.path} has no asset item`);
                  return asset;
                });
              },
            );
          },
        ),
        delete: api.brains.assets.delete.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const found = await rowById('asset', input.params.assetId);
          if (found?.kind !== 'asset') throw errors.NOT_FOUND(NOT_FOUND.asset);
          if (found.state === 'complete') enforceIfMatch(signal, found.etag);
          let removed = found;
          const deleted = await refused('asset', errors.NOT_FOUND, errors, () =>
            removeTarget(
              context,
              {
                kind: PATH_KIND.asset,
                path: found.path,
                expectedId: input.params.assetId,
                beforeDelete: (current) => {
                  enforceIfMatch(signal, current.state === 'complete' ? current.etag : undefined);
                  removed = { ...found, ...current };
                },
              },
              input.query?.permanent === true,
            ),
          );
          return answered('brains_assets_delete', errors, async () => {
            const asset = await itemOf('asset', removed);
            if (!asset) throw new Error('The deleted asset has no file item');
            return { asset, trashEntry: await trashEntryOf(deleted.trashEntryId) };
          });
        }),
      },
      symlinks: {
        delete: api.brains.symlinks.delete.handler(async ({ input, errors, context, signal }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const found = await rowById('symlink', input.params.symlinkId);
          const symlink = await itemOf('symlink', found);
          if (found === undefined || symlink === undefined)
            throw errors.NOT_FOUND(NOT_FOUND.symlink);
          enforceIfMatch(signal);
          await refused('symlink', errors.NOT_FOUND, errors, () =>
            deleteBrainSymlink(write(context), found.path, input.params.symlinkId),
          );
          return symlink;
        }),
      },
    },
  });
  const handler = createBrainPublicApiHandler(router, authorized, brainHandlerOptions(options));
  return publicApiOperations(handler);
}

function referenceOf(row: StoredFileRow): KnownFileReference[] {
  switch (row.kind) {
    case 'document':
      return [{ kind: 'document', documentId: row.id }];
    case 'asset':
      return [{ kind: 'asset', assetId: row.id }];
    case 'folder':
      return [{ kind: 'folder', folderId: row.id }];
    case 'symlink':
      return [];
  }
}

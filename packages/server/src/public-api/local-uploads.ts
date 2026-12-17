import {
  publicApiRequestIssues,
  takesRetryAfter,
  uploadProblemError,
} from '@inkeep/openknowledge-core/public-api';
import {
  CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES,
  UPLOAD_PROBLEM_TITLES,
  withPublishedNameReason,
} from '@inkeep/openknowledge-core/uploads';
import { implement, type ORPCError } from '@orpc/server';
import { brainDocumentByIdReader, type DocumentItemReader } from '../document-listing.ts';
import { type FileItemOptions, fileItemsOf } from '../file-listing.ts';
import type { ResolvedPrincipal } from '../identity/principal-resolver.ts';
import type {
  LocalUploadAnswer,
  LocalUploadCaller,
  LocalUploadRefusal,
  LocalUploads,
  UploadedItemReads,
} from '../local-uploads.ts';
import type { DocRegistry, NamespaceRepository, StoredFileRow } from '../storage/providers.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import {
  answeringCreatedOrExisting,
  enforceIfMatch,
  withoutRetryAfter,
  withRetryAfter,
} from './handler.ts';
import { localV1Routes } from './local-v1-routes.ts';

export interface LocalUploadsPublicApiOptions extends BrainFamilyOptions {
  readonly uploads: LocalUploads;
  readonly namespace: Pick<NamespaceRepository, 'fileById' | 'fileAtPath'>;
  readonly items: FileItemOptions;
  readonly registry: Pick<DocRegistry, 'pathForId'>;
  readonly documentItem: DocumentItemReader;
}

function refusalError(refused: LocalUploadRefusal): ORPCError<string, unknown> {
  const { kind: _kind, type, message, ...details } = withPublishedNameReason(refused);
  const error = uploadProblemError({ type, ...details }, message ?? UPLOAD_PROBLEM_TITLES[type]);
  if (!takesRetryAfter(error)) return error;
  if (refused.retryAfterSeconds !== undefined)
    return withRetryAfter(error, String(refused.retryAfterSeconds));
  return error.code === 'TOO_MANY_REQUESTS' ? withoutRetryAfter(error) : error;
}

function answered<T>(answer: LocalUploadAnswer<T>): T {
  if (answer.kind === 'refused') throw refusalError(answer);
  return answer.value;
}

const ASSET_NOT_FOUND: LocalUploadRefusal = {
  kind: 'refused',
  type: 'urn:openknowledge:error:asset-not-found',
};

export interface UploadedItemSource {
  readonly namespace: Pick<NamespaceRepository, 'fileById'>;
  readonly items: FileItemOptions;
  readonly registry: Pick<DocRegistry, 'pathForId'>;
  readonly documentItem: DocumentItemReader;
  readonly projectId: string;
}

async function storedAssetItem(
  items: FileItemOptions,
  projectId: string,
  row: Extract<StoredFileRow, { readonly kind: 'asset' }>,
  includeDownloadLink: boolean,
) {
  const [item] = await fileItemsOf(items, [row], includeDownloadLink);
  if (item?.kind !== 'asset') throw new Error(`No asset item was built for ${row.path}`);
  return { ...item, brainId: projectId };
}

export function uploadedItemReads(source: UploadedItemSource): UploadedItemReads {
  return {
    asset: async (assetId) => {
      const row = await source.namespace.fileById('asset', assetId);
      return row?.kind === 'asset'
        ? storedAssetItem(source.items, source.projectId, row, false)
        : undefined;
    },
    document: brainDocumentByIdReader(source.documentItem, source.registry, source.projectId),
  };
}

export function createLocalUploadsPublicApi(options: LocalUploadsPublicApiOptions) {
  const { uploads, namespace, items, registry } = options;
  const family = brainFamily(options, { resource: 'brain' });
  const api = implement(localV1Routes.uploads.contract)
    .$context<BrainRequestContext>()
    .use(family.authorized)
    .use(family.owned)
    .use(family.semantics);
  const uploadsApi = api.use(async ({ next }) => {
    try {
      return await next();
    } catch (error) {
      const [issue] = publicApiRequestIssues(error);
      if (issue === undefined) throw error;
      throw refusalError({
        kind: 'refused',
        type: 'urn:openknowledge:error:invalid-request',
        message: issue.message,
        ...(issue.field === '' ? {} : { field: issue.field }),
      });
    }
  }).brains.uploads;
  const assetsApi = api.brains.assets;
  const callerOf = (context: {
    readonly actor: { readonly actor: { readonly id: string } };
    readonly principal?: ResolvedPrincipal;
  }): LocalUploadCaller => {
    const principalId = context.actor.actor.id;
    return {
      principalId,
      user: {
        id: principalId,
        name: context.principal?.displayName ?? '',
        image: null,
        email: context.principal?.displayEmail ?? '',
      },
    };
  };
  const assetItemOf = async (row: StoredFileRow | undefined, includeDownloadLink = false) => {
    if (row?.kind !== 'asset') throw refusalError(ASSET_NOT_FOUND);
    return storedAssetItem(items, options.projectId, row, includeDownloadLink);
  };
  const reads = uploadedItemReads({
    namespace,
    items,
    registry,
    documentItem: options.documentItem,
    projectId: options.projectId,
  });
  return family.serve(
    {
      brains: {
        uploads: {
          create: uploadsApi.create.handler(
            answeringCreatedOrExisting(async ({ input, context }) => {
              const { brainId: _brainId, ...body } = input;
              const answer = answered(await uploads.create(callerOf(context), body, reads));
              return { created: answer.kind === 'upload', answer };
            }),
          ),
          get: uploadsApi.get.handler(async ({ input, context }) =>
            answered(await uploads.get(callerOf(context), input.uploadId, reads)),
          ),
          complete: uploadsApi.complete.handler(async ({ input, context, signal }) =>
            answered(
              await uploads.complete(callerOf(context), input.uploadId, reads, () =>
                enforceIfMatch(signal),
              ),
            ),
          ),
          end: uploadsApi.end.handler(({ input, context, signal }) =>
            answered(uploads.end(callerOf(context), input.uploadId, () => enforceIfMatch(signal))),
          ),
          delete: uploadsApi.delete.handler(({ input, context, signal }) =>
            answered(
              uploads.discard(callerOf(context), input.uploadId, () => enforceIfMatch(signal)),
            ),
          ),
        },
        assets: {
          get: assetsApi.get.handler(async ({ input }) =>
            assetItemOf(
              await namespace.fileById('asset', input.assetId),
              input.includeDownloadLink,
            ),
          ),
          lookup: assetsApi.lookup.handler(async ({ input, errors }) => {
            if (input.path === undefined || input.reference !== undefined)
              throw errors.BAD_REQUEST({ message: 'Name the file by `path` on this brain.' });
            return assetItemOf(
              await namespace.fileAtPath('asset', input.path),
              input.includeDownloadLink,
            );
          }),
        },
      },
    },
    { maxBodyBytes: CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES },
  );
}

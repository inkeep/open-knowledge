import * as z from 'zod';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  LINK_CANDIDATE_PAGE_CAP,
} from '../../constants/asset-links.ts';
import { DocumentSchema } from '../../schemas/api/document-read.ts';
import {
  AssetDeletedSchema,
  AssetMovedSchema,
  DocumentDeletedSchema,
  DocumentMovedSchema,
  FolderDeletedSchema,
  FolderDuplicatedSchema,
  FolderMovedSchema,
} from '../../schemas/api/file-actions.ts';
import {
  AssetIdSchema,
  FolderIdSchema,
  filePathSchema,
  SymlinkIdSchema,
} from '../../schemas/api/file-item-fields.ts';
import { AssetSchema, FolderSchema, SymlinkSchema } from '../../schemas/api/file-items.ts';
import { AGENT_IDENTITY_HEADERS } from '../agent-headers.ts';
import { booleanQuery } from '../boolean-query.ts';
import { createDocuments, editBrain, uploadFiles } from '../brain/actions.ts';
import { procedure } from '../define.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { type CauseCode, causes } from '../errors/causes/index.ts';
import { FOLDER_SYNC_OPERATION_ROUTE_HEADERS } from '../folder-sync-refusals.ts';
import { brainAction, brainActionsLimitedByWrite } from '../permission.ts';
import { DOCUMENT_IF_MATCH_HEADER } from '../request-headers.ts';
import { responseEnum } from '../response-enum.ts';
import { detailedInputHeaders, NotFoundResourceSchema } from '../schemas.ts';
import { FolderNotFoundSchema, SymlinkNotFoundSchema } from './files.ts';
import {
  assetMoveTooLarge,
  brainBase,
  brainEditAction,
  brainRef,
  changeSummary,
  documentIdBase,
  documentIdRef,
  fileChangeIdempotencyKey,
  keyedChangeErrors,
  notFoundError,
  operationTooLarge,
} from './shared.ts';

const documentActionHeaders = [
  ...AGENT_IDENTITY_HEADERS,
  ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS,
  DOCUMENT_IF_MATCH_HEADER,
];
const assetActionHeaders = [
  ...AGENT_IDENTITY_HEADERS,
  ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS,
  {
    name: 'If-Match',
    description:
      'Send the current asset’s quoted `etag`, a list of acceptable tags or `*` for any existing asset. A stale tag returns `412` and leaves the asset in place.',
  },
];

const foldersBase = `${brainBase}/folders`;
const folderIdBase = `${foldersBase}/{folderId}`;
const assetIdBase = `${brainBase}/assets/{assetId}`;
const symlinkIdBase = `${brainBase}/symlinks/{symlinkId}`;

const FileMoveRequestSchema = z
  .strictObject({
    path: filePathSchema(
      'Full brain-relative path the item moves to, with its extension for a document or asset, such as `guides/setup.md`.',
    ).max(4096),
    summary: changeSummary,
    idempotencyKey: fileChangeIdempotencyKey,
  })
  .meta({ id: 'FileMoveRequest', description: 'Where a document, folder or asset moves to.' });

const FileDuplicateRequestSchema = z
  .strictObject({ summary: changeSummary, idempotencyKey: fileChangeIdempotencyKey })
  .optional()
  .meta({
    id: 'FileDuplicateRequest',
    description: 'A copy of a document, folder or asset, made next to the original.',
  });

const FolderCreateRequestSchema = z
  .strictObject({
    path: filePathSchema(
      'Full brain-relative path of the new folder, with no trailing slash, such as `guides/setup`.',
    ).max(4096),
    summary: changeSummary,
    idempotencyKey: fileChangeIdempotencyKey,
  })
  .meta({ id: 'FolderCreateRequest', description: 'The folder to create.' });

const AssetNotFoundSchema = z
  .object({
    resource: responseEnum(['asset', 'brain'], {
      description:
        'What was not found: `asset` when no asset has that ID, or `brain` when no brain matches `brainId`.',
    }),
  })
  .meta({ id: 'AssetResource', description: 'Which resource was not found.' });

const DocumentNotFoundSchema = NotFoundResourceSchema;

const params = {
  document: z.strictObject(documentIdRef),
  folder: z.strictObject({ ...brainRef, folderId: FolderIdSchema }),
  asset: z.strictObject({ ...brainRef, assetId: AssetIdSchema }),
  symlink: z.strictObject({ ...brainRef, symlinkId: SymlinkIdSchema }),
};

const permanentQuery = booleanQuery.optional().meta({
  description:
    'When true, deletes for good instead of trashing; nothing deleted this way can be restored, and a Cloud brain may erase its history, versions and comments. Where the brain keeps no trash, every delete is for good.',
});

const includeQuery = (description: string) => booleanQuery.optional().meta({ description });

const noBody = z.undefined().optional();

const noQuery = z.strictObject({}).optional();

const missing = {
  document: 'A missing or trashed document answers `404` with `data.resource` `document`.',
  folder:
    'A missing or trashed folder answers `404` with `data.resource` `folder`; the brain root cannot be moved, copied or deleted.',
  asset: 'A missing or trashed asset answers `404` with `data.resource` `asset`.',
  symlink: 'A missing symlink returns `404` with `data.resource` set to `symlink`.',
} as const;

const moveLinks =
  'Links to it are rewritten (see `links`); until they are indexed, the move answers `503` `LINKS_NOT_READY`. An occupied destination answers `409`; a refused move moves nothing.';

const fileActionErrors = <S extends z.ZodType, const Codes extends readonly CauseCode[]>(
  data: S,
  ...codes: Codes
) => ({
  NOT_FOUND: { data },
  ...FOLDER_SYNC_ADMISSION_CAUSES,
  ...causes(...codes),
});

const moveNodeErrors = <S extends z.ZodType>(data: S) => ({
  ...fileActionErrors(
    data,
    'RESERVED_DOCUMENT_NAME',
    'PATH_ESCAPE',
    'LINKS_NOT_READY',
    'DOCUMENT_ALREADY_EXISTS',
    'NAME_COLLISION',
    'STORAGE_ERROR',
    'STORAGE_FULL',
    'OUTSIDE_BRAIN',
    'BRAIN_BUSY',
  ),
  ...keyedChangeErrors,
});

const duplicateNodeErrors = <S extends z.ZodType>(data: S) => ({
  ...fileActionErrors(
    data,
    'RESERVED_DOCUMENT_NAME',
    'PATH_ESCAPE',
    'DOCUMENT_ALREADY_EXISTS',
    'NAME_COLLISION',
    'STORAGE_ERROR',
    'STORAGE_FULL',
    'OUTSIDE_BRAIN',
    'BRAIN_BUSY',
  ),
  ...keyedChangeErrors,
  ...operationTooLarge,
});

const deletePermission = brainAction(
  editBrain,
  'You can delete items even at the storage limit. Local requests need no credentials.',
);

export const moveDocument = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${documentIdBase}/move`,
    operationId: 'brains_documents_move',
    summary: 'Move or rename a document',
    description:
      'Moves the document to `path`, preserving its ID and history. Check `links.skipped` and `links.incomplete` for links the move could not rewrite. A new extension can change `documentType`. Without a document extension, Markdown keeps its extension and text returns `400`. Occupied destinations return `409`, unindexed links `503` `LINKS_NOT_READY`, and missing or trashed documents `404` (`data.resource` is `document`). With a quoted `If-Match` tag, the move can wait up to five seconds for an editor save, returning `429` on timeout.',
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: true,
    headers: documentActionHeaders,
  },
)
  .errors(moveNodeErrors(DocumentNotFoundSchema))
  .input(
    z.strictObject({
      params: params.document,
      query: noQuery,
      body: FileMoveRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(DocumentMovedSchema);

export const moveFolder = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${folderIdBase}/move`,
    operationId: 'brains_folders_move',
    summary: 'Move or rename a folder',
    description: `Moves or renames a folder and all its contents to \`path\`, keeping every item’s ID. The brain root cannot be moved. ${moveLinks}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(moveNodeErrors(FolderNotFoundSchema))
  .input(
    z.strictObject({
      params: params.folder,
      query: z
        .strictObject({
          includeMoved: includeQuery(
            'Include `moved` listing items inside the folder before and after the move, with their previous paths.',
          ),
        })
        .optional(),
      body: FileMoveRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(FolderMovedSchema);

export const moveAsset = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${assetIdBase}/move`,
    operationId: 'brains_assets_move',
    summary: 'Move or rename an asset',
    description: `Moves or renames an asset to \`path\`, keeping its ID. ${moveLinks} Document extensions require a skill companion in a live skill folder. Moves can fail above ${ASSET_RENAME_REFERENCE_CEILING} linking documents or ${LINK_CANDIDATE_PAGE_CAP.toLocaleString('en-US')} possible mentions on Cloud.`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: true,
    headers: assetActionHeaders,
  },
)
  .errors({
    ...moveNodeErrors(AssetNotFoundSchema),
    ...causes(
      'RENAME_TOO_MANY_DOCUMENTS',
      'DOCUMENT_IN_CONFLICT',
      'ASSET_UPLOADING',
      'TOO_MANY_AGENT_SESSIONS',
    ),
    ...assetMoveTooLarge,
  })
  .input(
    z.strictObject({
      params: params.asset,
      query: noQuery,
      body: FileMoveRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(AssetMovedSchema);

export const duplicateDocument = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${documentIdBase}/duplicate`,
    operationId: 'brains_documents_duplicate',
    summary: 'Duplicate a document',
    description:
      'Copies the document next to the original under an available name with a new ID. `title`, `size` and `version` can lag about 20 seconds.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: brainActionsLimitedByWrite(
      [createDocuments],
      'Copying a document requires `createDocuments`. Local requests need no credentials.',
    ),
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'create',
    headers: documentActionHeaders,
  },
)
  .errors(duplicateNodeErrors(DocumentNotFoundSchema))
  .input(
    z.strictObject({
      params: params.document,
      query: noQuery,
      body: FileDuplicateRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(DocumentSchema);

export const duplicateFolder = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${folderIdBase}/duplicate`,
    operationId: 'brains_folders_duplicate',
    summary: 'Duplicate a folder',
    description:
      'Copies a folder and its documents, subfolders, and assets next to the original under an available name, assigning new IDs. Symlinks and unfinished uploads are not copied. The brain root cannot be copied.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: brainActionsLimitedByWrite(
      [createDocuments, uploadFiles],
      'Copying documents requires `createDocuments`. Copying assets requires `upload`. Folders may require both. Local requests need no credentials.',
    ),
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'create',
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(duplicateNodeErrors(FolderNotFoundSchema))
  .input(
    z.strictObject({
      params: params.folder,
      query: z
        .strictObject({
          includeCreated: includeQuery(
            'Include `created` listing the items in the new folder copy.',
          ),
        })
        .optional(),
      body: FileDuplicateRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(FolderDuplicatedSchema);

export const duplicateAsset = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${assetIdBase}/duplicate`,
    operationId: 'brains_assets_duplicate',
    summary: 'Duplicate an asset',
    description:
      'Copies a completed asset next to the original under an available name with a new ID.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: brainActionsLimitedByWrite(
      [uploadFiles],
      'Copying an asset requires `upload`. Local requests need no credentials.',
    ),
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'create',
    headers: assetActionHeaders,
  },
)
  .errors({
    ...fileActionErrors(
      AssetNotFoundSchema,
      'RESERVED_DOCUMENT_NAME',
      'ASSET_UPLOADING',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'BRAIN_BUSY',
      'NOT_IMPLEMENTED',
    ),
    ...keyedChangeErrors,
  })
  .input(
    z.strictObject({
      params: params.asset,
      query: noQuery,
      body: FileDuplicateRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(AssetSchema);

export const deleteDocument = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: documentIdBase,
    operationId: 'brains_documents_delete',
    summary: 'Delete a document',
    description: `Deletion is permanent with \`permanent=true\` or if trash is unavailable. Otherwise, use \`trashEntry\` to restore the document. Cloud keeps trashed documents for seven days. If you lose the response, find the entry with \`brains_trash_list\`. ${missing.document} With a quoted \`If-Match\` tag, deletion can wait up to five seconds for an editor save, returning \`429\` on timeout.`,
  },
  {
    credentials: 'api-client',
    permission: brainAction(
      editBrain,
      'Deletion can free space even at the storage limit. Local requests need no credentials.',
    ),
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'delete',
    idempotent: true,
    headers: documentActionHeaders,
  },
)
  .errors(
    fileActionErrors(
      DocumentNotFoundSchema,
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
    ),
  )
  .input(
    z.strictObject({
      params: params.document,
      query: z.strictObject({ permanent: permanentQuery }).optional(),
      body: noBody,
      headers: detailedInputHeaders,
    }),
  )
  .output(DocumentDeletedSchema);

export const deleteFolder = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: folderIdBase,
    operationId: 'brains_folders_delete',
    summary: 'Delete a folder',
    description: `Deletes a folder and its contents as one trash entry unless \`permanent=true\` (restore with \`trashEntry\`). Locally, ignored paths like \`node_modules\`, \`.git\`, and \`.env\` remain on disk. The brain root cannot be deleted.`,
  },
  {
    credentials: 'api-client',
    permission: deletePermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'delete',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(
    fileActionErrors(
      FolderNotFoundSchema,
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'DOCUMENT_IN_CONFLICT',
      'CONCURRENT_OPERATION',
      'GIT_OPERATION_IN_PROGRESS',
      'STORAGE_ERROR',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
    ),
  )
  .input(
    z.strictObject({
      params: params.folder,
      query: z
        .strictObject({
          permanent: permanentQuery,
          includeDeleted: includeQuery(
            'Include `deleted` listing the items inside the folder just before deletion.',
          ),
        })
        .optional(),
      body: noBody,
      headers: detailedInputHeaders,
    }),
  )
  .output(FolderDeletedSchema);

export const deleteAsset = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: assetIdBase,
    operationId: 'brains_assets_delete',
    summary: 'Delete an asset',
    description:
      'Moves completed assets to trash for seven days on Cloud unless `permanent=true`. Deletes `incomplete` uploads permanently with `trashEntry: null`. Returns `409` while `uploading`.',
  },
  {
    credentials: 'api-client',
    permission: deletePermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'delete',
    idempotent: true,
    headers: assetActionHeaders,
  },
)
  .errors(
    fileActionErrors(
      AssetNotFoundSchema,
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'NAME_COLLISION',
      'GIT_OPERATION_IN_PROGRESS',
      'ASSET_UPLOADING',
      'STORAGE_ERROR',
      'OUTSIDE_BRAIN',
    ),
  )
  .input(
    z.strictObject({
      params: params.asset,
      query: z.strictObject({ permanent: permanentQuery }).optional(),
      body: noBody,
      headers: detailedInputHeaders,
    }),
  )
  .output(AssetDeletedSchema);

export const deleteSymlink = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: symlinkIdBase,
    operationId: 'brains_symlinks_delete',
    summary: 'Delete a symlink',
    description: `Deletes the symlink without deleting its target. Returns the symlink as \`brains_symlinks_get\` would before deletion. Symlinks do not go to the trash. ${missing.symlink}`,
  },
  {
    credentials: 'api-client',
    permission: deletePermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'delete',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(fileActionErrors(SymlinkNotFoundSchema, 'RESERVED_DOCUMENT_NAME'))
  .input(
    z.strictObject({
      params: params.symlink,
      query: noQuery,
      body: noBody,
      headers: detailedInputHeaders,
    }),
  )
  .output(SymlinkSchema);

export const createFolder = procedure(
  {
    method: 'POST',
    path: foldersBase,
    inputStructure: 'detailed',
    operationId: 'brains_folders_create',
    summary: 'Create a folder',
    description:
      'Creates an empty folder at `path`. A folder or file already at `path` answers `409` (`DOCUMENT_ALREADY_EXISTS` or `NAME_COLLISION`). A `503` with `committed: true` means the folder was made but its answer could not be built: list its parent rather than sending the request again under a new key.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'create',
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors({
    NOT_FOUND: notFoundError,
    ...FOLDER_SYNC_ADMISSION_CAUSES,
    ...keyedChangeErrors,
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'DOCUMENT_ALREADY_EXISTS',
      'NAME_COLLISION',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'OUTSIDE_BRAIN',
      'BRAIN_BUSY',
    ),
  })
  .input(
    z.strictObject({
      params: z.strictObject(brainRef),
      query: noQuery,
      body: FolderCreateRequestSchema,
      headers: detailedInputHeaders,
    }),
  )
  .output(FolderSchema);

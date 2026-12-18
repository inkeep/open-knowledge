import * as z from 'zod';
import { FILE_KINDS, FolderIdSchema, SymlinkIdSchema } from '../../schemas/api/file-item-fields.ts';
import {
  FilePageSchema,
  FolderRevisionsSchema,
  FolderSchema,
  SymlinkSchema,
} from '../../schemas/api/file-items.ts';
import { booleanQuery } from '../boolean-query.ts';
import { DirectoryPathSchema } from '../brain-content-schemas.ts';
import { procedure } from '../define.ts';
import { causes } from '../errors/causes/index.ts';
import { IncludeTotalCountSchema } from '../list-count.ts';
import { LIST_SORT_ERRORS, SORT_ORDERS, sortableList } from '../list-sort.ts';
import { brainMembership } from '../permission.ts';
import { responseEnum } from '../response-enum.ts';
import {
  CursorSchema,
  detailedInputHeaders,
  PAGE_PAGINATION,
  pageLimitSchema,
} from '../schemas.ts';
import { BrainApiIdSchema, memberReadPermission } from './shared.ts';

export const FILE_LIST_MAX_LIMIT = 5000;
export const FILE_LIST_DEFAULT_LIMIT = 50;
const fileSort = sortableList({
  fields: {
    name: { means: 'including extension.', backedBy: ['path'] },
    extension: { means: 'file extension.', backedBy: ['path'] },
    updatedAt: { means: 'last change.', backedBy: { kinds: FILE_KINDS, fields: ['updatedAt'] } },
    size: { means: 'bytes.', backedBy: { kinds: ['document', 'asset'], fields: ['size'] } },
    sizeWithHistory: {
      means: '`size` plus `historyBytes`.',
      backedBy: { kinds: ['document', 'asset'], fields: ['size', 'historyBytes'] },
    },
  },
  defaultField: 'name',
  defaultOrder: 'asc',
  natural: {
    name: 'file_name',
    reason: 'files and folders together by name, then by `path` ascending and `id` ascending',
  },
  ties: 'Within groups, unsized entries sort last by size in either direction. Ties by name, path, then ID.',
});
export const FILE_SORT_FIELDS = fileSort.fields;
export const FILE_SORT_ORDERS = SORT_ORDERS;
export const FILE_GROUPS = ['none', 'folders', 'files'] as const;
export const FILE_NAME_ORDERS = ['natural', 'upper', 'lower', 'unicode'] as const;
export const FOLDER_REVISIONS_MAX = 500;

export type FileSortField = (typeof FILE_SORT_FIELDS)[number];
export type FileSortOrder = (typeof FILE_SORT_ORDERS)[number];
export type FileGroup = (typeof FILE_GROUPS)[number];
export type FileNameOrder = (typeof FILE_NAME_ORDERS)[number];

const filesBase = '/v1/brains/{brainId}/files';
const foldersBase = '/v1/brains/{brainId}/folders';
const symlinksBase = '/v1/brains/{brainId}/symlinks';

const filePermission = { requires: brainMembership, text: memberReadPermission } as const;

const kindQuery = z.preprocess(
  (value: unknown) => (typeof value === 'string' ? [value] : value),
  z.array(z.enum(FILE_KINDS)).min(1).max(FILE_KINDS.length),
);

export const FolderNotFoundSchema = z
  .object({
    resource: responseEnum(['folder', 'brain'], {
      description: 'Identifies the missing folder or brain.',
    }),
  })
  .meta({ id: 'FolderResource', description: 'Which resource was not found.' });

export const SymlinkNotFoundSchema = z
  .object({
    resource: responseEnum(['symlink', 'brain'], {
      description: 'Identifies the missing symlink or brain.',
    }),
  })
  .meta({ id: 'SymlinkResource', description: 'Which resource was not found.' });

const ETagHeaderSchema = z.string().min(1).meta({
  description:
    'ETag for the entire listing. On subsequent first-page requests, pass it in `If-None-Match` to revalidate it. A `304` lets you reuse all pages, including the listed upload times. Omitted locally and with `includeDownloadLink=true`.',
});

export const listFiles = procedure(
  {
    method: 'GET',
    inputStructure: 'detailed',
    outputStructure: 'detailed',
    path: filesBase,
    operationId: 'brains_files_list',
    summary: 'List the files of a brain',
    description: `Lists documents, assets, folders and symlinks in \`folderId\` or \`folderPath\` (not both; neither lists the root); \`recursive=true\` adds subfolders. Keep filters and sort across pages; \`412\` \`LISTING_CHANGED\` means restart. A listed upload shows its declared \`size\` and the first \`updatedAt\` read until the \`ETag\` changes.`,
  },
  {
    credentials: 'api-client',
    defaultOrder: fileSort.defaultOrder,
    sortBy: fileSort.sortBy,
    permission: filePermission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
    headers: [
      {
        name: 'If-None-Match',
        description:
          'Send the first page’s `ETag` without a `cursor`. If the listing is unchanged, the server returns `304` with no body. Upload progress alone leaves the listing unchanged.',
      },
    ],
  },
)
  .errors({
    ...LIST_SORT_ERRORS,
    ...causes('LISTING_CHANGED', 'ASSET_LINK_UNAVAILABLE'),
    NOT_FOUND: { data: FolderNotFoundSchema },
  })
  .input(
    z.strictObject({
      params: z.strictObject({ brainId: BrainApiIdSchema }),
      query: z.strictObject({
        kind: kindQuery.optional().meta({
          description:
            'Repeat this parameter to include several kinds, such as `kind=document&kind=asset`. Omit to include all kinds.',
        }),
        folderId: FolderIdSchema.optional().meta({
          description: 'ID of the folder to list. Omit if using `folderPath`.',
        }),
        folderPath: DirectoryPathSchema.optional().meta({
          description:
            'Folder path relative to the brain. Symlinks resolve to their target folder. Use an empty string for the root. Omit if using `folderId`.',
        }),
        recursive: booleanQuery.default(false).meta({
          description:
            'Include all subfolders and their contents. By default, only direct children are listed.',
        }),
        ...fileSort.shape,
        group: z.enum(FILE_GROUPS).default('none').meta({
          description: 'Put folders first (`folders`), last (`files`) or mix all entries (`none`).',
        }),
        nameOrder: z.enum(FILE_NAME_ORDERS).default('natural').meta({
          description:
            'Natural order ignores case and compares numbers by value, so `file2` precedes `file10`. Use `upper` or `lower` to put names starting with that case first, then sort naturally. `unicode` compares UTF-8 bytes.',
        }),
        cursor: CursorSchema,
        limit: pageLimitSchema({
          maximum: FILE_LIST_MAX_LIMIT,
          defaultLimit: FILE_LIST_DEFAULT_LIMIT,
          description: 'Maximum entries per page.',
        }),
        includeTotalCount: IncludeTotalCountSchema,
        includeDownloadLink: booleanQuery.optional().meta({
          description:
            'Include `link` and `expiresAt` for each asset. Anyone with the link can download the asset until it expires.',
        }),
      }),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(
    z.discriminatedUnion('status', [
      z.object({
        status: z.literal(200),
        headers: z.object({ etag: ETagHeaderSchema.optional() }),
        body: FilePageSchema,
      }),
      z.object({
        status: z.literal(304).meta({
          description:
            'The listing matches the `ETag` sent as `If-None-Match`. No body. An upload can have received more parts since the listed `updatedAt`.',
        }),
        headers: z.object({ etag: ETagHeaderSchema }),
      }),
    ]),
  );

export const getFolder = procedure(
  {
    method: 'GET',
    path: `${foldersBase}/{folderId}`,
    operationId: 'brains_folders_get',
    summary: 'Get a folder',
    description:
      'Returns folder metadata by ID. Pass `folderId` to `brains_files_list` to list its contents; the brain root has no folder ID.',
  },
  { credentials: 'api-client', permission: filePermission, stability: 'stable', effect: 'read' },
)
  .errors({ NOT_FOUND: { data: FolderNotFoundSchema } })
  .input(z.strictObject({ brainId: BrainApiIdSchema, folderId: FolderIdSchema }))
  .output(FolderSchema);

export const lookupFolder = procedure(
  {
    method: 'GET',
    path: `${foldersBase}/lookup`,
    operationId: 'brains_folders_lookup',
    summary: 'Look up a folder by its path',
    description: `Returns folder metadata by path. Symlinks resolve to the target folder and its own \`path\`. An empty path returns \`400\` because the root has no folder ID. Paths that don’t resolve to a folder return \`404\` with \`data.resource\` set to \`folder\`.`,
  },
  { credentials: 'api-client', permission: filePermission, stability: 'stable', effect: 'read' },
)
  .errors({ NOT_FOUND: { data: FolderNotFoundSchema } })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      path: DirectoryPathSchema.refine((path) => path !== '', {
        error: 'The brain root has no folder item; list it with brains_files_list.',
      }).meta({ description: 'Full brain-relative path of the folder, such as `guides/setup`.' }),
    }),
  )
  .output(FolderSchema);

export const getFolderRevisions = procedure(
  {
    method: 'QUERY',
    path: `${foldersBase}/revisions`,
    operationId: 'brains_folders_revisions_get',
    summary: 'Get folder revisions',
    description: `Returns \`folderRevision\` for up to ${FOLDER_REVISIONS_MAX} folders in request order. Missing folders return \`null\`. Compare these values with \`brains_files_list\` to refresh only folders that changed. For the root, use \`If-None-Match\` instead.`,
  },
  { credentials: 'api-client', permission: filePermission, stability: 'stable', effect: 'read' },
)
  .errors({ NOT_FOUND: {} })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      folderIds: z.array(FolderIdSchema).min(1).max(FOLDER_REVISIONS_MAX).meta({
        description: 'IDs of the folders to read.',
      }),
    }),
  )
  .output(FolderRevisionsSchema);

export const getSymlink = procedure(
  {
    method: 'GET',
    path: `${symlinksBase}/{symlinkId}`,
    operationId: 'brains_symlinks_get',
    summary: 'Get a symlink',
    description:
      'Returns a symlink and its current target by symlink ID. Missing or deleted symlinks return `404` with `data.resource` set to `symlink`.',
  },
  { credentials: 'api-client', permission: filePermission, stability: 'stable', effect: 'read' },
)
  .errors({ NOT_FOUND: { data: SymlinkNotFoundSchema } })
  .input(z.strictObject({ brainId: BrainApiIdSchema, symlinkId: SymlinkIdSchema }))
  .output(SymlinkSchema);

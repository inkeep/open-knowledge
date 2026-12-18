import * as z from 'zod';
import { TrashEmptyResultSchema } from '../../schemas/api/pages.ts';
import { AGENT_IDENTITY_HEADERS, AGENT_IDENTITY_HEADERS_DESCRIPTION } from '../agent-headers.ts';
import { procedure } from '../define.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { causes } from '../errors/causes/index.ts';
import { FOLDER_SYNC_OPERATION_ROUTE_HEADERS } from '../folder-sync-refusals.ts';
import { IncludeTotalCountSchema } from '../list-count.ts';
import { CursorSchema, LimitSchema, PAGE_PAGINATION } from '../schemas.ts';
import {
  PublicTrashEntrySchema,
  PublicTrashListSchema,
  PublicTrashRestoreSchema,
} from '../trash-entries.ts';
import {
  brainBase,
  brainEditAction,
  brainReadPermission,
  brainRef,
  changeSummary,
  notFoundError,
  PUBLIC_API_HOST_COVERAGE,
} from './shared.ts';

const trashBase = `${brainBase}/trash`;
const trashReadErrors = { NOT_FOUND: notFoundError, ...causes('BRAIN_BUSY') } as const;
const hostCoverage = PUBLIC_API_HOST_COVERAGE['local-server-and-cloud'];
const TrashEntryIdSchema = z.string().min(1).meta({
  description:
    'Use `trashEntry.id` from the delete response when `trashEntry` is present, or `id` from `brains_trash_list`. To list entries, run `openknowledge trash list` or use the MCP `trash` tool’s `list` operation. A deleted folder and its contents share one entry.',
});

export const listTrash = procedure(
  {
    method: 'GET',
    path: trashBase,
    operationId: 'brains_trash_list',
    summary: 'List the trash',
    description: `Lists trashed documents, folders, and assets with deletion and expiry times. Refresh from page 1 to see newly trashed items.\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'deletedAt', direction: 'desc' },
        { field: 'id', direction: 'asc' },
      ],
    },
    permission: brainReadPermission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors(trashReadErrors)
  .input(
    z.strictObject({
      ...brainRef,
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(PublicTrashListSchema);

export const getTrashEntry = procedure(
  {
    method: 'GET',
    path: `${trashBase}/{entryId}`,
    operationId: 'brains_trash_get',
    summary: 'Get a trash entry',
    description: `Returns one trash entry by ID.\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'stable',
    effect: 'read',
  },
)
  .errors(trashReadErrors)
  .input(z.strictObject({ ...brainRef, entryId: TrashEntryIdSchema }))
  .output(PublicTrashEntrySchema);

const trashWriteErrors = {
  NOT_FOUND: notFoundError,
  ...FOLDER_SYNC_ADMISSION_CAUSES,
} as const;

export const deleteTrashEntry = procedure(
  {
    method: 'DELETE',
    path: `${trashBase}/{entryId}`,
    operationId: 'brains_trash_delete',
    summary: 'Permanently delete a trash entry',
    description: `Permanently deletes one trash entry and returns it. ${AGENT_IDENTITY_HEADERS_DESCRIPTION}\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'delete',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors({ ...trashWriteErrors, ...causes('TRASH_ENTRY_STALE') })
  .input(z.strictObject({ ...brainRef, entryId: TrashEntryIdSchema }))
  .output(PublicTrashEntrySchema);

export const restoreTrashEntry = procedure(
  {
    method: 'POST',
    path: `${trashBase}/{entryId}/restore`,
    operationId: 'brains_trash_restore',
    summary: 'Restore a trash entry',
    description: `Restores a document, asset or folder to its original place or nearest existing parent (see \`restoredPath\`). Name conflicts add a suffix such as \`-1\`, but a restored skill folder returns \`409\` (\`DOCUMENT_ALREADY_EXISTS\`). Restore Cloud documents within seven days to recover their history and comments.\n\nA repeated successful restore returns \`200\`. Locally, \`503\` with \`committed: false\` restored nothing, so retry; after \`409\` \`GIT_OPERATION_IN_PROGRESS\`, retry once Git finishes.\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'action',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors({
    ...trashWriteErrors,
    ...causes(
      'RESERVED_DOCUMENT_NAME',
      'PATH_ESCAPE',
      'DOCUMENT_ALREADY_EXISTS',
      'TRASH_ENTRY_STALE',
      'DOCUMENT_IN_CONFLICT',
      'CONCURRENT_OPERATION',
      'GIT_OPERATION_IN_PROGRESS',
    ),
  })
  .input(z.strictObject({ ...brainRef, entryId: TrashEntryIdSchema, summary: changeSummary }))
  .output(PublicTrashRestoreSchema);

export const emptyTrash = procedure(
  {
    method: 'DELETE',
    path: trashBase,
    operationId: 'brains_trash_empty',
    summary: 'Empty the trash',
    description: `Permanently deletes all entries in the trash. \`failed\` reports how many entries could not be deleted. ${AGENT_IDENTITY_HEADERS_DESCRIPTION}\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'stable',
    effect: 'delete',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(trashWriteErrors)
  .input(z.strictObject(brainRef))
  .output(z.object(TrashEmptyResultSchema.shape));

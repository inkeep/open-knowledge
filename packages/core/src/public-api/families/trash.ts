import * as z from 'zod';
import { TrashEmptyResultSchema } from '../../schemas/api/pages.ts';
import { AGENT_IDENTITY_HEADERS, AGENT_IDENTITY_HEADERS_DESCRIPTION } from '../agent-headers.ts';
import { procedure } from '../define.ts';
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
  PUBLIC_API_HOST_COVERAGE,
  readErrors,
  writeErrors,
} from './shared.ts';

const trashBase = `${brainBase}/trash`;
const noTrash = 'Local servers without trash return `503` without `Retry-After`.';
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
    description: `Lists deleted documents, folders and assets with deletion and expiration dates. Pass \`nextCursor\` as \`cursor\` for the next page. To see items deleted since you started, refresh from the first page. ${noTrash}\n\n${hostCoverage}`,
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
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors(readErrors)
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
    description: `Returns a trash entry or \`404\` if it’s no longer in the trash. ${noTrash}\n\n${hostCoverage}`,
  },
  { credentials: 'api-client', permission: brainReadPermission, stability: 'beta', effect: 'read' },
)
  .errors(readErrors)
  .input(z.strictObject({ ...brainRef, entryId: TrashEntryIdSchema }))
  .output(PublicTrashEntrySchema);

export const deleteTrashEntry = procedure(
  {
    method: 'DELETE',
    path: `${trashBase}/{entryId}`,
    operationId: 'brains_trash_delete',
    summary: 'Permanently delete a trash entry',
    description: `Permanently deletes one trash entry and returns it as \`brains_trash_get\` answered it. If someone restored or deleted the item after you read it, cloud requests return \`409\` (\`TRASH_ENTRY_STALE\`). ${noTrash} ${AGENT_IDENTITY_HEADERS_DESCRIPTION}\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(writeErrors)
  .input(z.strictObject({ ...brainRef, entryId: TrashEntryIdSchema }))
  .output(PublicTrashEntrySchema);

export const restoreTrashEntry = procedure(
  {
    method: 'POST',
    path: `${trashBase}/{entryId}/restore`,
    operationId: 'brains_trash_restore',
    summary: 'Restore a trash entry',
    description: `Restores a document, asset or folder to its original place or nearest existing parent (see \`restoredPath\`). Name conflicts add a suffix such as \`-1\`, but a restored skill folder returns \`409\` (\`DOC_ALREADY_EXISTS\`). Restore Cloud documents within seven days to recover their history and comments.\n\nA repeated successful restore returns \`200\`. Locally, \`503\` with \`committed: false\` restored nothing, so retry; after \`409\` \`GIT_OPERATION_IN_PROGRESS\`, retry once Git finishes. ${noTrash}\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'beta',
    effect: 'action',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(writeErrors)
  .input(z.strictObject({ ...brainRef, entryId: TrashEntryIdSchema, summary: changeSummary }))
  .output(PublicTrashRestoreSchema);

export const emptyTrash = procedure(
  {
    method: 'DELETE',
    path: trashBase,
    operationId: 'brains_trash_empty',
    summary: 'Empty the trash',
    description: `Permanently deletes the contents of the trash. The \`failed\` count shows how many entries remain because deletion failed. ${noTrash} ${AGENT_IDENTITY_HEADERS_DESCRIPTION}\n\n${hostCoverage}`,
  },
  {
    credentials: 'api-client',
    permission: brainEditAction,
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, ...FOLDER_SYNC_OPERATION_ROUTE_HEADERS],
  },
)
  .errors(writeErrors)
  .input(z.strictObject(brainRef))
  .output(z.object(TrashEmptyResultSchema.shape));

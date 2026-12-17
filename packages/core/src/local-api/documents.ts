import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { IncludeTotalCountSchema } from '../public-api/list-count.ts';
import { CursorSchema, LimitSchema, PAGE_PAGINATION } from '../public-api/schemas.ts';
import {
  DismissDocNoticeRequestSchema,
  DismissDocNoticeSuccessSchema,
  DocNoticesSuccessSchema,
} from '../schemas/api/doc-notices.ts';
import {
  DocumentRefreshRequestSchema,
  DocumentRefreshSuccessSchema,
} from '../schemas/api/document-read.ts';
import { localServer } from './admission.ts';

const DismissDocNoticeInputSchema = z.strictObject(DismissDocNoticeRequestSchema.shape);

const DocumentRefreshInputSchema = z.strictObject(DocumentRefreshRequestSchema.shape);

const listDocNotices = procedure(
  {
    method: 'GET',
    path: '/v1/local/doc-notices',
    operationId: 'local_docNotices_list',
    summary: 'List document notices',
    description:
      'Lists unresolved notices on the current branch after external edits. A notice can indicate a conflict, a backup or a paused save.\n\nPass `nextCursor` as `cursor` on the same server. Dismissed or resolved notices disappear between pages. Restart from the first page to see new notices.',
    tags: ['Doc notices'],
  },
  {
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc', comparison: 'numeric' },
      ],
    },
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(DocNoticesSuccessSchema);

const dismissDocNotice = procedure(
  {
    method: 'POST',
    path: '/v1/local/doc-notices/dismiss',
    operationId: 'local_docNotices_dismiss',
    summary: 'Dismiss a document notice',
    description:
      'Dismisses the notice on the document at `path`. Repeating the request is safe. If the notice is gone or its path has changed, `dismissed` is false.',
    tags: ['Doc notices'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'action' },
)
  .input(DismissDocNoticeInputSchema)
  .output(DismissDocNoticeSuccessSchema);

const refreshDocumentsFromDisk = procedure(
  {
    method: 'POST',
    path: '/v1/local/documents/refresh',
    operationId: 'local_documents_refresh',
    summary: 'Re-read documents from disk',
    description:
      'Checks each document for external changes and imports them from disk. `found` counts changed files.',
    tags: ['Documents'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'action' },
)
  .input(DocumentRefreshInputSchema)
  .output(DocumentRefreshSuccessSchema);

export const localDocNoticesContract = {
  list: listDocNotices,
  dismiss: dismissDocNotice,
};

export const localDocumentsContract = {
  refresh: refreshDocumentsFromDisk,
};

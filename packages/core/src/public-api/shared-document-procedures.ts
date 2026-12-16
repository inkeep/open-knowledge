import * as z from 'zod';
import { procedure } from './define.ts';
import { DocumentGrantEtagSchema } from './document-access.ts';
import { FileEntryLocatorSchema, StableDocumentIdSchema } from './file-entry.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import {
  CursorSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
  pageLimitSchema,
  UserSchema,
  WorkspaceFieldsSchema,
  WorkspaceIdSchema,
} from './schemas.ts';
import { timestampSchema } from './timestamps.ts';

const SHARED_DOCUMENT_LIMIT_MAX = 50;

const SharedDocumentSchema = z
  .object({
    id: StableDocumentIdSchema,
    etag: DocumentGrantEtagSchema.meta({
      description:
        'Identifies your direct share of this document, not its content. To leave, send it as `ifMatch` to `brains_documents_access_remove` with your own user ID.',
    }),
    brainId: FileEntryLocatorSchema.shape.projectId.meta({
      description: 'ID of the brain containing the document.',
    }),
    title: z.string().min(1).meta({
      description:
        'Current filename without folders. Markdown documents omit the extension. Text documents include it.',
    }),
    sharedBy: UserSchema.nullable().meta({
      description:
        'Who shared the document, or `null` if the original record lacks this information.',
    }),
    sharedAt: timestampSchema('When you received access. Older shares may use an estimated time.'),
    createdAt: timestampSchema(
      'When this share was created, equal to `sharedAt`; sharing the document again while this share is active keeps it.',
    ),
    workspace: z
      .object({
        workspaceId: WorkspaceIdSchema,
        alias: WorkspaceFieldsSchema.shape.alias,
        name: WorkspaceFieldsSchema.shape.name,
      })
      .meta({
        description:
          'Workspace containing the document. A direct share does not grant membership. `workspaces_list` excludes workspaces where you’re only a Guest.',
      }),
    url: z.url().meta({
      description:
        'Link to open the document in a browser. A document path starting with `settings`, `skills` or `-` in any letter case carries a `-/` prefix, as in `https://example.com/acme/roadmap/~/-/settings/billing.md`. Use the link as returned. Opening it requires current access.',
      examples: ['https://example.com/acme/roadmap/~/Plans/Q4%20roadmap.md'],
    }),
  })
  .meta({ id: 'SharedDocument', description: 'A document shared directly with you.' });

const SharedDocumentPageSchema = z.object({
  items: z.array(SharedDocumentSchema).meta({
    description:
      'Direct shares, newest first. The server skips documents you can no longer access. Follow `nextCursor` even if a page is empty or has fewer than `limit` items.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const listMySharedDocuments = procedure(
  {
    method: 'GET',
    path: '/v1/me/shared-documents',
    operationId: 'me_sharedDocuments_list',
    summary: 'List documents shared with you',
    description:
      'Lists documents shared directly with you, including accepted document invitations. To read a document with `brains_documents_content_get`, pass its `brainId` and use its `id` as `documentId`.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'sharedAt', direction: 'desc' },
        { field: 'brainId', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
    },
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Requires a signed-in account. If the server cannot check permissions or locate a document, it returns `503` without a partial list. Retry later.',
    },
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: pageLimitSchema({
        maximum: SHARED_DOCUMENT_LIMIT_MAX,
        defaultLimit: 20,
        description: 'Maximum number of shares to read for this page.',
      }),
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(SharedDocumentPageSchema);

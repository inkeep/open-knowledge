import * as z from 'zod';
import { DocumentSchema } from '../schemas/api/document-read.ts';
import { BrainPathIdSchema } from './contract-shared.ts';
import { procedure } from './define.ts';
import {
  DocumentGrantVersionSchema,
  GuestUserSchema,
  PublicDocumentDirectRoleSchema,
  recipientKindDescription,
} from './document-access.ts';
import { BRAIN_ACCESS_CAUSES } from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import { brainRelationAction } from './permission.ts';
import { closedResponseUnion } from './response-union.ts';
import {
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
  UserSchema,
} from './schemas.ts';
import { timestampSchema } from './timestamps.ts';

const BrainDocumentShareSchema = z
  .object({
    document: DocumentSchema,
    person: closedResponseUnion(
      z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('member').meta({ description: recipientKindDescription }),
            user: UserSchema,
          })
          .meta({
            id: 'MemberShareRecipient',
            description: 'A workspace member who received access.',
          }),
        z
          .object({
            kind: z.literal('guest').meta({ description: recipientKindDescription }),
            user: GuestUserSchema,
          })
          .meta({
            id: 'GuestShareRecipient',
            description:
              'A Guest who received access. Guests open only documents shared with them.',
          }),
      ]),
      {
        id: 'ShareRecipient',
        description: 'The person who received access. Check `kind` for a member or a Guest.',
      },
    ),
    role: PublicDocumentDirectRoleSchema,
    grantVersion: DocumentGrantVersionSchema,
    sharedBy: UserSchema.nullable().meta({
      description:
        'Who shared the document, or `null` if the original record lacks this information.',
    }),
    sharedAt: timestampSchema(
      'When this person received access. Older shares may use an estimated time.',
    ),
    createdAt: timestampSchema(
      'Same as `sharedAt`. Sharing the document again leaves this timestamp unchanged while the original share is active.',
    ),
  })
  .meta({
    id: 'BrainDocumentShare',
    description: 'A document shared directly with one person.',
  });

const BrainDocumentSharePageSchema = z
  .object({
    items: z.array(BrainDocumentShareSchema).meta({
      description:
        'Direct shares, newest first. Excludes deleted documents and former workspace members. Skipping deleted documents can leave a page short or empty. Follow `nextCursor` until it is `null`.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({
    id: 'BrainDocumentSharePage',
    description: 'One page of a brain’s direct document shares.',
  });

export const listBrainDocumentShares = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/document-shares',
    operationId: 'brains_documentShares_list',
    summary: 'List direct document shares',
    description:
      'Lists one entry per document and recipient, including who shared it and when. Excludes access inherited from workspace or brain roles. To stop sharing, pass the entry’s `grantVersion` to `brains_documents_access_remove`. If access changes during a read or between pages (`CONCURRENT_OPERATION`), restart from the first page.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'sharedAt', direction: 'desc' },
        { field: 'document.id', direction: 'desc' },
        { field: 'person.user.userId', direction: 'desc' },
      ],
    },
    permission: {
      requires: brainRelationAction('can_share'),
      text: 'Requires `can_share` on the brain (Owners and Editors). Workspace Admins also need this permission. Retry later if the server cannot check permissions or locate a document (`503`).',
    },
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({ NOT_FOUND: {}, ...BRAIN_ACCESS_CAUSES, ...causes('CONCURRENT_OPERATION') })
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(BrainDocumentSharePageSchema);

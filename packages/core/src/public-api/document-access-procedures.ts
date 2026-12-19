import { z } from 'zod';
import { AccessCurrentEtagSchema } from './access-etag.ts';
import { ACCESS_APPLIES, BrainPathIdSchema } from './contract-shared.ts';
import { procedure } from './define.ts';
import {
  AddDocumentAccessInputSchema,
  DocumentAccessListInputSchema,
  DocumentIdSchema,
  PublicDocumentAccessAddedSchema,
  PublicDocumentAccessEntrySchema,
  PublicDocumentAccessListSchema,
  PublicDocumentGeneralAccessChangeSchema,
  RemoveDocumentAccessInputSchema,
  SetDocumentGeneralAccessInputSchema,
} from './document-access.ts';
import { documentAccessCauses } from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { notServedLocally } from './families/shared.ts';
import { brainRelationAction, documentAction, fileAction } from './permission.ts';
import { VERSION_IF_MATCH_HEADER } from './request-headers.ts';
import {
  booleanQuery,
  detailedInputHeaders,
  NotFoundResourceSchema,
  PAGE_PAGINATION,
  UserIdSchema,
} from './schemas.ts';

const base = '/v1/brains/{brainId}/documents/{documentId}/access';
const BLOCKED_ACCESS_TEXT =
  ' A `409` `BRAIN_ACCESS_BLOCKED` means an earlier access update failed. Nothing changed. Resolve that error before retrying.';
const SHARERS_TEXT =
  'Brain Owners and workspace members with Editor access can share. Guests and workspace Admins without a brain role cannot.';
const permission = {
  requires: { ...documentAction('can_share'), whenDeleted: brainRelationAction('can_share') },
  text: `Requires \`can_share\` on the document. For a deleted file, \`includeDeleted=true\` requires \`can_share\` on the brain instead. ${SHARERS_TEXT}${BLOCKED_ACCESS_TEXT}`,
} as const;
const shareChange = fileAction(
  'share',
  `${SHARERS_TEXT} ${notServedLocally}${BLOCKED_ACCESS_TEXT}`,
);
const DocumentAccessNotFoundSchema = NotFoundResourceSchema.meta({
  id: 'DocumentAccessNotFound',
  description:
    'Which resource was not found, when the brain names it. Absent when the document access record is missing or inaccessible.',
});

const errors = {
  NOT_FOUND: { data: DocumentAccessNotFoundSchema.optional() },
  ...documentAccessCauses(shareChange),
  ...causes(
    'CONCURRENT_OPERATION',
    'SHARING_CONFLICT',
    'CURSOR_STALE',
    'TEAM_WORKSPACE_REQUIRED',
    'BRAIN_ACCESS_BLOCKED',
  ),
};
const conditionalErrors = { ...errors, PRECONDITION_FAILED: { data: AccessCurrentEtagSchema } };
const addErrors = { ...errors, ...causes('INVITATION_REQUIRED') };
const readAccessCauses = causes(
  'INSUFFICIENT_ROLE',
  'DOCUMENT_SHARE_ONLY',
  'BRAIN_ACTION_SUPERSEDED',
  'BRAIN_ACTION_STALE',
);
const listErrors = {
  NOT_FOUND: errors.NOT_FOUND,
  ...readAccessCauses,
  ...causes('CONCURRENT_OPERATION', 'CURSOR_STALE', 'BRAIN_ACCESS_BLOCKED'),
};
const getErrors = {
  NOT_FOUND: errors.NOT_FOUND,
  ...readAccessCauses,
  ...causes('CONCURRENT_OPERATION', 'BRAIN_ACCESS_BLOCKED'),
};
const target = {
  brainId: BrainPathIdSchema,
  documentId: DocumentIdSchema,
};
const recipient = { ...target, userId: UserIdSchema };
const includeDeleted = booleanQuery.optional().meta({
  description:
    'Include retained sharing settings on a deleted document by ID (requires brain sharing permission). Defaults to `false`.',
});

export const listDocumentAccess = procedure(
  {
    method: 'GET',
    path: base,
    operationId: 'brains_documents_access_list',
    summary: 'List who can access a document',
    description:
      'Lists direct and inherited access and `generalAccess`. For a deleted document, `includeDeleted=true` returns retained settings, or `404` if none remain. Use `direct.etag` as `ifMatch` to remove a share, or the top-level `etag` to change `generalAccess`.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'recipient',
      reason: 'ascending recipient ID (`user.id` for members and Guests)',
    },
    permission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
    mcp: {
      summary:
        'List who can access a document. For a deleted file, set includeDeleted to true. Only rows with a non-null direct field have a retained share. When an error carries Retry-After, wait and list again. On CURSOR_STALE, restart from the first page.',
    },
  },
)
  .errors(listErrors)
  .input(
    DocumentAccessListInputSchema.omit({ targetMissing: true }).extend({
      brainId: BrainPathIdSchema,
      includeDeleted,
    }),
  )
  .output(PublicDocumentAccessListSchema);

export const getDocumentAccess = procedure(
  {
    method: 'GET',
    path: `${base}/{userId}`,
    operationId: 'brains_documents_access_get',
    summary: 'Get a person’s document access',
    description:
      'Returns one person’s effective document role, access source, and direct share (if any). Pass `includeDeleted=true` for a deleted document. `404` can also mean the document is missing or hidden from you.',
  },
  {
    credentials: 'api-client',
    permission,
    stability: 'stable',
    effect: 'read',
    mcp: {
      summary:
        'Get one person’s access. A missing or hidden document can also return not-found. For a deleted file, set includeDeleted to true and check direct for a retained share. Inherited roles alone do not indicate a share.',
    },
  },
)
  .errors(getErrors)
  .input(z.strictObject({ ...recipient, includeDeleted }))
  .output(PublicDocumentAccessEntrySchema);

export const addDocumentAccess = procedure(
  {
    method: 'POST',
    path: base,
    operationId: 'brains_documents_access_add',
    summary: 'Share a document with existing accounts',
    description:
      'Grants direct Viewer access to active workspace members, existing recipients, or Guests whose current verified email accepted a document invitation in this brain. `INVITATION_REQUIRED` lists ineligible users and nothing changes. New shares may notify recipients. Use `workspaces_invitations_create` with `kind: "document"` to invite others.',
  },
  {
    credentials: 'api-client',
    permission: shareChange,
    stability: 'stable',
    effect: 'action',
    idempotent: false,
    mcp: {
      summary:
        'Grant Viewer access to one document by account ID to active workspace members, Guests whose verified current address accepted a document invitation in this brain, or people it is already shared with; anyone else returns invitation-required and needs a document invitation from the app or Cloud API. New shares may notify recipients in the app and by email. Access can take a moment to apply',
    },
  },
)
  .errors(addErrors)
  .input(AddDocumentAccessInputSchema.omit({ kind: true }).extend({ brainId: BrainPathIdSchema }))
  .output(PublicDocumentAccessAddedSchema);

export const updateDocumentAccess = procedure(
  {
    method: 'PATCH',
    path: base,
    operationId: 'brains_documents_access_update',
    summary: "Set a document's general access",
    description:
      'Sets a document’s `generalAccess` to `workspace` (all workspace members except Guests can view) or `restricted`. Only Restricted brains in Team workspaces accept `workspace`. In a Team brain, `restricted` clears the document setting but brain access stays. Requires the top-level `etag` from `brains_documents_access_list` as `ifMatch`.',
  },
  {
    credentials: 'api-client',
    permission: shareChange,
    stability: 'stable',
    ifMatch: 'handler',
    headers: [VERSION_IF_MATCH_HEADER],
    effect: 'update',
    idempotent: false,
    mcp: {
      summary:
        'Open a document in a Private brain to workspace members except Guests as Viewers, or back to the people added and those the brain gives access; access can take a moment to apply',
    },
  },
)
  .errors(conditionalErrors)
  .input(
    SetDocumentGeneralAccessInputSchema.omit({ kind: true }).extend({
      brainId: BrainPathIdSchema,
    }),
  )
  .output(PublicDocumentGeneralAccessChangeSchema);

export const removeDocumentAccess = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: `${base}/{userId}`,
    operationId: 'brains_documents_access_remove',
    summary: 'Remove a direct document role',
    description: `Removes one direct role; other shares remain. Returns the person’s access before removal: unless \`accessFrom\` is \`document\`, they keep that \`role\`. Guests leave the workspace guest list when their last direct role ends.\n\nSend \`direct.etag\` from \`brains_documents_access_list\` as \`ifMatch\`. List deleted files with \`includeDeleted=true\`. To leave, use your \`id\` from \`me_get\` and the \`etag\` from \`me_sharedDocuments_list\`. A stale \`ifMatch\` returns \`412\` with the current \`etag\` in \`data\`. ${ACCESS_APPLIES}`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'document-access-removal',
        self: { object: 'document', relation: 'can_view' },
        other: { object: 'document', relation: 'can_share' },
      },
      text: `Removing someone else requires \`can_share\` on the document (brain Owners and members with Editor access). Removing yourself requires only \`can_view\` and returns \`404\` if you have no direct role.${BLOCKED_ACCESS_TEXT}`,
    },
    stability: 'stable',
    ifMatch: 'handler',
    headers: [VERSION_IF_MATCH_HEADER],
    effect: 'delete',
    idempotent: false,
    mcp: {
      summary:
        'Remove one direct document role, or your own to leave a document shared with you; inherited brain access and other grants stay, and the change can take a moment to apply',
    },
  },
)
  .errors(conditionalErrors)
  .input(
    z.strictObject({
      params: z.strictObject(recipient),
      query: RemoveDocumentAccessInputSchema.pick({ ifMatch: true }),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(PublicDocumentAccessEntrySchema);

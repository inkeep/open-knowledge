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
import { BRAIN_ACCESS_CAUSES } from './errors/causes/brain-access.ts';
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
  ...BRAIN_ACCESS_CAUSES,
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
const getErrors = {
  NOT_FOUND: errors.NOT_FOUND,
  ...BRAIN_ACCESS_CAUSES,
  ...causes('CONCURRENT_OPERATION', 'BRAIN_ACCESS_BLOCKED'),
};
const target = {
  brainId: BrainPathIdSchema,
  documentId: DocumentIdSchema,
};
const recipient = { ...target, userId: UserIdSchema };
const includeDeleted = booleanQuery.optional().meta({
  description:
    'Set to true to inspect retained sharing settings on a deleted file by ID. Requires sharing permission on the brain. Defaults to false.',
});

export const listDocumentAccess = procedure(
  {
    method: 'GET',
    path: base,
    operationId: 'brains_documents_access_list',
    summary: 'List who can access a document',
    description:
      'Lists direct document roles and inherited access separately. Check `generalAccess` for workspace-wide access. For a deleted file, set `includeDeleted=true`. A non-null `direct` identifies a retained share. Send `direct.etag` as `ifMatch` to remove a direct share or the top-level `etag` to restore restricted access. If no sharing settings remain, the API returns `404`.\n\nOn `409` `CURSOR_STALE`, restart from the first page. If a change fails with a `Retry-After` header, wait and fetch the list again before retrying.',
  },
  {
    credentials: 'api-client',
    defaultOrder: { kind: 'fields', keys: [{ field: 'user.id', direction: 'asc' }] },
    permission,
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
    mcp: {
      summary:
        'List who can access a document. For a deleted file, set includeDeleted to true. Only rows with a non-null direct field have a retained share. When an error carries Retry-After, wait and list again. On CURSOR_STALE, restart from the first page.',
    },
  },
)
  .errors(errors)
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
      'Returns one person’s effective role, its source and any direct role. For a deleted file, set `includeDeleted=true`. Only a non-null `direct` field indicates a retained share.\n\nA `404` can mean the person is absent from the list or the document is missing or inaccessible. Check every page of the list to confirm the person is absent.',
  },
  {
    credentials: 'api-client',
    permission,
    stability: 'beta',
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
    description: `Grants Viewer access to up to 100 existing accounts. Each must be an active workspace member, a Guest whose verified current address accepted a document invitation in this brain, or someone this document is already shared with; others get \`INVITATION_REQUIRED\` naming their \`userIds\`, and nothing changes. New shares may send email and app notifications. Inherited and identical roles stay unchanged. ${ACCESS_APPLIES}\n\nFor invitations, use \`workspaces_invitations_create\` with \`kind: document\`.`,
  },
  {
    credentials: 'api-client',
    permission: shareChange,
    stability: 'beta',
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
    description: `Use \`workspace\` to let all workspace members except Guests view the document without joining the brain. Use \`restricted\` to limit access to people with direct or inherited access. Send the list's top-level \`etag\` as \`ifMatch\`; a stale one returns \`412\` with the current \`etag\` in \`data\`. For a deleted file, list with \`includeDeleted=true\`.\n\nSetting \`workspace\` returns \`409\` in a Team brain (\`SHARING_CONFLICT\`) or Personal workspace (\`TEAM_WORKSPACE_REQUIRED\`). ${ACCESS_APPLIES}`,
  },
  {
    credentials: 'api-client',
    permission: shareChange,
    stability: 'beta',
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
    stability: 'beta',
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

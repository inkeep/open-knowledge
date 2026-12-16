import { z } from 'zod';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { accessEtagSchema } from './access-etag.ts';
import { BrainAudienceSchema, BrainRoleSchema } from './brain-permissions.ts';
import { BrainRefusalReasonsSchema } from './capabilities.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import { OperationRefusalSchema } from './families/shared.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import { REFUSAL_CAUSES } from './refusal-causes.ts';
import { STABLE_DOCUMENT_ID_DESCRIPTION } from './resource-id-descriptions.ts';
import { responseEnum } from './response-enum.ts';
import { closedResponseUnion } from './response-union.ts';
import {
  BrainMembershipChangeSchema,
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PublicBrainMembershipChangeSchema,
  publicBrainMembershipChange,
  UserIdSchema,
  UserSchema,
} from './schemas.ts';
import { nullableEmailSchema } from './string-formats.ts';

export const DocumentIdSchema = ResourceIdSchemas.document.meta({
  description: `${STABLE_DOCUMENT_ID_DESCRIPTION} Use the \`id\` from \`brains_documents_lookup\` or the \`documentId\` from a comment thread. Paths are invalid here.`,
});
const managementReasonMeanings = {
  credential: 'sign in again',
  permission: 'you cannot manage sharing',
  not_found: 'not found',
  invalid_request: 'fix the request',
  stale: 'access changing; recheck first, unless removing your own role',
  sharing_conflict: 'clashes with sharing',
  team_workspace_required: 'only `restricted` allowed',
  cursor_stale: 'restart paging',
  unavailable: 'retry shortly',
} as const;
type ManagementReason = keyof typeof managementReasonMeanings;
const managementReasons = Object.keys(managementReasonMeanings) as [
  ManagementReason,
  ...ManagementReason[],
];
const describeManagementReasons = (reasons: readonly ManagementReason[]) =>
  `${reasons.map((reason) => `\`${reason}\` (${managementReasonMeanings[reason]})`).join(', ')}.`;
const managementReason = z
  .enum(managementReasons)
  .meta({ description: describeManagementReasons(managementReasons) });
const managementConflictReason = managementReason.extract([
  'stale',
  'sharing_conflict',
  'team_workspace_required',
  'cursor_stale',
]);
export const DocumentAccessManagementRefusalSchema = z
  .strictObject({
    ...problemTypeField,
    reason: managementReason,
    retryable: z.boolean().meta({
      description:
        'True only for `stale` or `unavailable`. Wait and check access before retrying, unless you’re removing your own role. For `credential`, sign in again. For `cursor_stale`, restart from the first page.',
    }),
  })
  .meta({
    id: 'DocumentAccessManagementRefusal',
    description: 'Why the document sharing request failed.',
  });
export const DOCUMENT_ACCESS_NOT_FOUND_MESSAGE = 'Document access was not found.';
export const DOCUMENT_ACCESS_NOT_FOUND = {
  message: DOCUMENT_ACCESS_NOT_FOUND_MESSAGE,
  data: { reason: 'not_found', retryable: false },
} as const satisfies {
  message: string;
  data: z.infer<typeof DocumentAccessManagementRefusalSchema>;
};

export const DocumentAccessForbiddenSchema = DocumentAccessManagementRefusalSchema.extend({
  reasons: BrainRefusalReasonsSchema.optional(),
}).meta({
  id: 'DocumentAccessForbidden',
  description:
    'A `permission` error. Check `reasons` for details. For example, `workspace_read_only` means a workspace Owner must subscribe before you can share.',
});

export const DocumentAccessConflictSchema = z
  .union([
    REFUSAL_CAUSES.brain_access_blocked,
    OperationRefusalSchema,
    DocumentAccessManagementRefusalSchema.extend({
      reason: managementConflictReason.meta({
        description: describeManagementReasons(managementConflictReason.options),
      }),
    }).meta({
      id: 'DocumentAccessManagementConflict',
      description: 'Why the requested change conflicts with current access.',
    }),
  ])
  .meta({
    id: 'DocumentAccessConflict',
    description:
      'Check `reason` for a server error, stale permissions, an outdated cursor or a sharing conflict. `brain_access_blocked` means an earlier access update needs attention. The response includes `brainId` only if you can view the brain.',
  });

export const DocumentAccessReadConflictSchema = z
  .union([
    REFUSAL_CAUSES.brain_access_blocked,
    OperationRefusalSchema,
    DocumentAccessManagementRefusalSchema.extend({
      reason: managementReason.extract(['stale']).meta({
        description: describeManagementReasons(['stale']),
      }),
      retryable: z.literal(true).meta({
        description: 'Always `true`. Wait before retrying.',
      }),
    }).meta({
      id: 'DocumentAccessStaleRead',
      description: 'Access changed during the request. Wait before retrying.',
    }),
  ])
  .meta({
    id: 'DocumentAccessReadConflict',
    description:
      'Check `reason` for a server error or stale permissions. `brain_access_blocked` means an earlier access update needs attention. The response includes `brainId` only if you can view the brain.',
  });

const inheritedAccessSource = {
  workspace: 'Workspace members inherit Editor access in a Team brain.',
  brain: 'Access comes from an assigned brain role.',
};
const inheritedAccessSourceDescription = Object.entries(inheritedAccessSource)
  .map(([value, meaning]) => `- \`${value}\` ${meaning}`)
  .join('\n');

const directRoleDescription = 'Role assigned directly on the document. Preserves inherited access.';
export const DocumentDirectRoleSchema = z
  .enum(['viewer'])
  .meta({ description: directRoleDescription });
export const PublicDocumentDirectRoleSchema = responseEnum(['viewer'], {
  description: directRoleDescription,
});
const effectiveRoleDescription =
  'Document role including inherited access. For deleted files, this describes sharing settings only. Check `direct` for a retained share.';
const directGrantDescription = 'Direct Viewer access, or `null` if the person has no direct role.';
export const DocumentGrantEtagSchema = accessEtagSchema(
  'Identifies this direct share. Send it as `ifMatch` when removing the share. If the person regains access, the new share has a different `etag`.',
);
export const DocumentGrantIfMatchSchema = accessEtagSchema(
  'The `etag` of the direct share, including the double quotes. A share that changed or was granted again returns `412` with the current `etag`.',
);
const generalAccessEtagSchema = accessEtagSchema(
  'Identifies this document’s general access setting. Send it as `ifMatch` to change the setting. Direct roles have their own `etag`.',
);
export const DocumentGeneralAccessIfMatchSchema = accessEtagSchema(
  'The general access `etag` from `brains_documents_access_list`, including the double quotes. A changed setting returns `412` with the current `etag`.',
);
export const GuestUserSchema = UserSchema.extend({
  email: nullableEmailSchema(
    'The Guest’s current email if they accepted an invitation sent to that address for a document in this brain, otherwise `null`.',
  ),
}).meta({
  id: 'GuestUser',
  description:
    'A Guest with an account. Their email is shown only once they accept an invitation sent to it for a document in this brain.',
});
export type GuestUser = z.infer<typeof GuestUserSchema>;
const documentAccessEntryFields = {
  role: BrainRoleSchema.meta({ description: effectiveRoleDescription }),
  direct: z
    .strictObject({ role: DocumentDirectRoleSchema, etag: DocumentGrantEtagSchema })
    .nullable()
    .meta({ description: directGrantDescription }),
  via: z.enum(['workspace', 'project', 'document']),
};
export const DocumentAccessEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('member'), user: UserSchema, ...documentAccessEntryFields }),
  z.strictObject({ kind: z.literal('guest'), user: GuestUserSchema, ...documentAccessEntryFields }),
]);
const accessViaDescription = `${inheritedAccessSourceDescription}\n- \`document\` Direct Viewer access applies because the person has no inherited access.`;
const publicDocumentAccessEntryFields = {
  role: responseEnum(['owner', 'editor', 'viewer'], { description: effectiveRoleDescription }),
  direct: z
    .strictObject({
      role: PublicDocumentDirectRoleSchema,
      etag: DocumentGrantEtagSchema,
    })
    .meta({
      id: 'DocumentDirectGrant',
      description: 'Viewer access assigned directly on the document.',
    })
    .nullable()
    .meta({ description: directGrantDescription }),
  inheritedFrom: responseEnum(['workspace', 'brain', 'document'], {
    description: accessViaDescription,
  }),
};
export const recipientKindDescription =
  'A `member` belongs to the workspace. A `guest` can open only documents shared with them.';
export const PublicDocumentAccessEntrySchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('member').meta({ description: recipientKindDescription }),
        user: UserSchema,
        ...publicDocumentAccessEntryFields,
      })
      .meta({
        id: 'MemberDocumentAccessEntry',
        description: 'A workspace member’s document role and how they received access.',
      }),
    z
      .strictObject({
        kind: z.literal('guest').meta({ description: recipientKindDescription }),
        user: GuestUserSchema,
        ...publicDocumentAccessEntryFields,
      })
      .meta({
        id: 'GuestDocumentAccessEntry',
        description:
          'A Guest’s document role. Guests have only the documents shared with them directly.',
      }),
  ]),
  {
    id: 'DocumentAccessEntry',
    description:
      'A person’s document role and how they received access. Check `kind` for a member or a Guest.',
  },
);
export const DocumentGeneralAccessSchema = z.enum(['restricted', 'workspace']).meta({
  description:
    'In a Restricted brain, `restricted` keeps direct and inherited access only, and `workspace` lets every signed-in workspace member, now or later, view the document; Guests gain nothing. Team brains always allow workspace access.',
});
const inheritedCountSchema = z.number().int().nonnegative().meta({
  description: 'Number of active members inheriting brain access before pagination.',
});
const audienceSummaryDescription = 'The brain’s audience and how many members inherit access.';
const documentAccessAudienceSchema = z
  .strictObject({ audience: BrainAudienceSchema, inheritedCount: inheritedCountSchema })
  .meta({ description: audienceSummaryDescription });
const publicDocumentAccessAudienceSchema = z
  .strictObject({
    audience: responseEnum(['team', 'restricted'], {
      description: BrainAudienceSchema.description,
    }),
    inheritedCount: inheritedCountSchema,
  })
  .meta({ description: audienceSummaryDescription });
const documentAccessGeneralAccess = responseEnum(['restricted', 'workspace'], {
  description:
    'General sharing setting. A deleted file cannot be opened through this setting. Team brains always use `workspace`. For Restricted brains, use `brains_documents_access_update` to change this setting.',
});
const documentAccessItemsDescription =
  'Members and Guests with direct or inherited access, with any direct role; in a Restricted brain, not those with only workspace-wide document access.';
export const DocumentAccessListSchema = z.strictObject({
  documentId: DocumentIdSchema,
  generalAccess: DocumentGeneralAccessSchema,
  project: documentAccessAudienceSchema,
  items: z.array(DocumentAccessEntrySchema),
  etag: generalAccessEtagSchema,
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});
export const PublicDocumentAccessListSchema = z
  .strictObject({
    documentId: DocumentIdSchema,
    generalAccess: documentAccessGeneralAccess,
    brain: publicDocumentAccessAudienceSchema,
    items: z
      .array(PublicDocumentAccessEntrySchema)
      .meta({ description: documentAccessItemsDescription }),
    etag: generalAccessEtagSchema,
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({
    id: 'DocumentAccessList',
    description: 'A page of document access records and the document’s general access setting.',
  });
export const DocumentAccessChangeSchema = BrainMembershipChangeSchema.extend({
  entries: z.array(DocumentAccessEntrySchema),
});
export const PublicDocumentAccessAddedSchema = z
  .strictObject({
    items: z.array(PublicDocumentAccessEntrySchema).meta({
      description:
        'One entry per person in the request, in request order, with their access after the change. Access can take a moment to apply.',
    }),
  })
  .meta({
    id: 'DocumentAccessAdded',
    description: 'The access of each person the document was shared with.',
  });
export const PublicDocumentAccessRemovedSchema = z
  .strictObject({
    entry: PublicDocumentAccessEntrySchema.meta({
      description:
        'The person’s access as it was before removal. If `inheritedFrom` is `brain` or `workspace`, they keep that inherited `role`; if it is `document`, they no longer have access.',
    }),
  })
  .meta({
    id: 'DocumentAccessRemoved',
    description: 'The direct share that was removed.',
  });
export const DocumentGeneralAccessChangeSchema = BrainMembershipChangeSchema.extend({
  documentId: DocumentIdSchema,
  generalAccess: DocumentGeneralAccessSchema,
  etag: generalAccessEtagSchema,
});
export const PublicDocumentGeneralAccessChangeSchema = PublicBrainMembershipChangeSchema.extend({
  documentId: DocumentIdSchema,
  etag: generalAccessEtagSchema,
  generalAccess: responseEnum(['restricted', 'workspace'], {
    description:
      'Effective document access after the change. In a Team brain this stays `workspace` even if you clear the document setting with `restricted`. Access changes can take a moment to apply.',
  }),
}).meta({
  id: 'DocumentGeneralAccessChange',
  description: 'A document’s saved general access setting and its `etag` for the next change.',
});

function publicInheritedFrom(
  via: 'project' | 'workspace' | 'document',
): 'brain' | 'workspace' | 'document' {
  return via === 'project' ? 'brain' : via;
}

export function publicDocumentAccessEntry(entry: DocumentAccessEntry): PublicDocumentAccessEntry {
  const { via, ...rest } = entry;
  return { ...rest, inheritedFrom: publicInheritedFrom(via) };
}

export function publicDocumentAccessList(list: DocumentAccessList): PublicDocumentAccessList {
  const { project, items, ...rest } = list;
  return { ...rest, brain: project, items: items.map(publicDocumentAccessEntry) };
}

export function publicDocumentAccessAdded(
  change: DocumentAccessChange,
): z.input<typeof PublicDocumentAccessAddedSchema> {
  return { items: change.entries.map(publicDocumentAccessEntry) };
}

export function publicDocumentAccessRemoved(
  change: DocumentAccessChange,
): z.input<typeof PublicDocumentAccessRemovedSchema> {
  const [entry, ...rest] = change.entries;
  if (entry === undefined || rest.length > 0)
    throw new Error('A document access removal answers exactly one entry');
  return { entry: publicDocumentAccessEntry(entry) };
}

export function publicDocumentGeneralAccessChange(
  change: DocumentGeneralAccessChange,
): z.input<typeof PublicDocumentGeneralAccessChangeSchema> {
  return publicBrainMembershipChange(change);
}
export const SetDocumentGeneralAccessInputSchema = z.strictObject({
  kind: z.literal('general'),
  documentId: DocumentIdSchema,
  ifMatch: DocumentGeneralAccessIfMatchSchema,
  generalAccess: DocumentGeneralAccessSchema,
});
export const DocumentAccessListInputSchema = z.strictObject({
  targetMissing: z.boolean().optional(),
  documentId: DocumentIdSchema,
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
});
export const DocumentAccessGetInputSchema = z.strictObject({
  targetMissing: z.boolean().optional(),
  documentId: DocumentIdSchema,
  userId: UserIdSchema,
});
export const AddDocumentAccessInputSchema = z.strictObject({
  kind: z.literal('add'),
  documentId: DocumentIdSchema,
  grants: z
    .array(z.strictObject({ userId: UserIdSchema, role: DocumentDirectRoleSchema }))
    .min(1)
    .max(100)
    .meta({
      description:
        'Existing accounts and their direct document roles. Each account can appear once.',
    }),
});
export const RemoveDocumentAccessInputSchema = z.strictObject({
  kind: z.literal('remove'),
  documentId: DocumentIdSchema,
  ifMatch: DocumentGrantIfMatchSchema,
  userId: UserIdSchema,
});
export const DocumentAccessServiceChangeInputSchema = z.discriminatedUnion('kind', [
  AddDocumentAccessInputSchema,
  RemoveDocumentAccessInputSchema.extend({ targetMissing: z.boolean().optional() }),
  SetDocumentGeneralAccessInputSchema.extend({ targetMissing: z.boolean().optional() }),
]);
export type DocumentGeneralAccess = z.infer<typeof DocumentGeneralAccessSchema>;
export type DocumentGeneralAccessChange = z.infer<typeof DocumentGeneralAccessChangeSchema>;
export type DocumentAccessServiceGeneralInput = Extract<
  DocumentAccessServiceChangeInput,
  { kind: 'general' }
>;
export type DocumentAccessServiceChangeInput = z.infer<
  typeof DocumentAccessServiceChangeInputSchema
>;
export type DocumentAccessServiceRemoveInput = Extract<
  DocumentAccessServiceChangeInput,
  { kind: 'remove' }
>;
export type DocumentAccessEntry = z.infer<typeof DocumentAccessEntrySchema>;
export type DocumentAccessList = z.infer<typeof DocumentAccessListSchema>;
export type DocumentAccessChange = z.infer<typeof DocumentAccessChangeSchema>;
export type PublicDocumentAccessEntry = z.input<typeof PublicDocumentAccessEntrySchema>;
export type PublicDocumentAccessList = z.input<typeof PublicDocumentAccessListSchema>;
export type PublicDocumentGeneralAccessChange = z.input<
  typeof PublicDocumentGeneralAccessChangeSchema
>;
export type DocumentAccessListInput = z.infer<typeof DocumentAccessListInputSchema>;
export type DocumentAccessGetInput = z.infer<typeof DocumentAccessGetInputSchema>;

export type DocumentAccessManagementRefusal = z.infer<typeof DocumentAccessManagementRefusalSchema>;

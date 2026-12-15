import { z } from 'zod';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { BrainAudienceSchema, BrainRoleSchema } from './brain-permissions.ts';
import { BrainRefusalReasonsSchema } from './capabilities.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import { OperationRefusalSchema } from './families/shared.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import { REFUSAL_CAUSES } from './refusal-causes.ts';
import { STABLE_DOCUMENT_ID_DESCRIPTION } from './resource-id-descriptions.ts';
import { responseEnum } from './response-enum.ts';
import {
  BrainMembershipChangeSchema,
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PublicBrainMembershipChangeSchema,
  publicBrainMembershipChange,
  UserIdSchema,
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
  personal_workspace: 'only `restricted` allowed',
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
  'personal_workspace',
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
const recipientKindDescription =
  'Whether the person is a workspace member or a Guest with access only to shared documents.';
const effectiveRoleDescription =
  'Document role including inherited access. For deleted files, this describes sharing settings only. Check `direct` for a retained share.';
const directGrantDescription = 'Direct Viewer access, or `null` if the person has no direct role.';
export const DocumentGrantVersionSchema = z.string().min(1).max(128).meta({
  description:
    'Identifies this direct share. Send it as `grantVersion` when removing the share. If the person regains access, the new share has a different version.',
});
const generalAccessVersionSchema = z.string().min(1).max(128).meta({
  description:
    'Version of this document’s general access setting. Send it with a change to that setting.',
});
const documentAccessEntryFields = {
  userId: UserIdSchema,
  name: z.string().meta({ description: 'Display name of the member or Guest.' }),
  email: nullableEmailSchema(
    'Always includes a member’s email. For a Guest, returns their current email only if they accepted an invitation sent to that address for a document in this brain. Otherwise returns `null`.',
  ),
  kind: z.enum(['member', 'guest']).meta({ description: recipientKindDescription }),
  role: BrainRoleSchema.meta({ description: effectiveRoleDescription }),
  direct: z
    .strictObject({ role: DocumentDirectRoleSchema, grantVersion: DocumentGrantVersionSchema })
    .nullable()
    .meta({ description: directGrantDescription }),
};
const accessViaDescription = `${inheritedAccessSourceDescription}\n- \`document\` Direct Viewer access applies because the person has no inherited access.`;
export const DocumentAccessEntrySchema = z.strictObject({
  ...documentAccessEntryFields,
  via: z.enum(['workspace', 'project', 'document']),
});
export const PublicDocumentAccessEntrySchema = z
  .strictObject({
    ...documentAccessEntryFields,
    kind: responseEnum(['member', 'guest'], { description: recipientKindDescription }),
    role: responseEnum(['owner', 'editor', 'viewer'], { description: effectiveRoleDescription }),
    direct: z
      .strictObject({
        role: PublicDocumentDirectRoleSchema,
        grantVersion: DocumentGrantVersionSchema,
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
  })
  .meta({
    id: 'DocumentAccessEntry',
    description: 'A person’s document role and how they received access.',
  });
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
  'Members and Guests with direct or inherited access, with any direct role; in a Restricted brain, not those with only workspace-wide document access. A Guest’s email appears once they accept an invitation to it for a document here.';
export const DocumentAccessListSchema = z.strictObject({
  documentId: DocumentIdSchema,
  generalAccess: DocumentGeneralAccessSchema,
  project: documentAccessAudienceSchema,
  items: z.array(DocumentAccessEntrySchema),
  generalAccessVersion: generalAccessVersionSchema,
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
    generalAccessVersion: generalAccessVersionSchema,
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({
    id: 'DocumentAccessList',
    description: 'A page of document access records and the document’s general access setting.',
  });
const remainingAccessDescription =
  'One entry per affected person. `access` shows inherited access, or `null` if they have none.';
const remainingAccessEntryDescription = 'Inherited access, or `null` if none.';
const inheritedRoleSchema = responseEnum(['owner', 'editor', 'viewer'], {
  description: 'Inherited effective brain role.',
});
export const DocumentAccessChangeSchema = BrainMembershipChangeSchema.extend({
  remainingAccess: z.array(
    z.strictObject({
      userId: UserIdSchema,
      access: z
        .strictObject({ via: z.enum(['project', 'workspace']), role: BrainRoleSchema })
        .nullable(),
    }),
  ),
});
export const PublicDocumentAccessChangeSchema = PublicBrainMembershipChangeSchema.extend({
  remainingAccess: z
    .array(
      z.strictObject({
        userId: UserIdSchema,
        access: z
          .strictObject({
            inheritedFrom: responseEnum(['brain', 'workspace'], {
              description: inheritedAccessSourceDescription,
            }),
            role: inheritedRoleSchema,
          })
          .meta({
            id: 'InheritedDocumentAccess',
            description: 'Access inherited from the brain or workspace.',
          })
          .nullable()
          .meta({ description: remainingAccessEntryDescription }),
      }),
    )
    .meta({ id: 'DocumentAccessRemainingAccess', description: remainingAccessDescription }),
}).meta({
  id: 'DocumentAccessChange',
  description: 'The sharing update and each affected person’s inherited access.',
});
export const DocumentGeneralAccessChangeSchema = BrainMembershipChangeSchema.extend({
  generalAccess: DocumentGeneralAccessSchema,
});
export const PublicDocumentGeneralAccessChangeSchema = PublicBrainMembershipChangeSchema.extend({
  generalAccess: responseEnum(['restricted', 'workspace'], {
    description:
      'Effective document access after the change. In a Team brain this stays `workspace` even if you clear the document setting with `restricted`. Access changes can take a moment to apply.',
  }),
}).meta({
  id: 'DocumentGeneralAccessChange',
  description: 'The change to a document’s general access.',
});

function publicInheritedFrom(via: 'project' | 'workspace'): 'brain' | 'workspace';
function publicInheritedFrom(
  via: 'project' | 'workspace' | 'document',
): 'brain' | 'workspace' | 'document';
function publicInheritedFrom(via: 'project' | 'workspace' | 'document') {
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

function publicRemainingAccess(
  remainingAccess: DocumentAccessChange['remainingAccess'],
): PublicDocumentAccessChange['remainingAccess'] {
  return remainingAccess.map(({ userId, access }) => ({
    userId,
    access:
      access === null
        ? null
        : { inheritedFrom: publicInheritedFrom(access.via), role: access.role },
  }));
}

export function publicDocumentAccessChange(
  change: DocumentAccessChange,
): z.input<typeof PublicDocumentAccessChangeSchema> {
  const { remainingAccess, ...rest } = publicBrainMembershipChange(change);
  return { ...rest, remainingAccess: publicRemainingAccess(remainingAccess) };
}

export function publicDocumentGeneralAccessChange(
  change: DocumentGeneralAccessChange,
): z.input<typeof PublicDocumentGeneralAccessChangeSchema> {
  return publicBrainMembershipChange(change);
}
export const SetDocumentGeneralAccessInputSchema = z.strictObject({
  kind: z.literal('general'),
  documentId: DocumentIdSchema,
  generalAccessVersion: generalAccessVersionSchema,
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
  grantVersion: DocumentGrantVersionSchema,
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
export type PublicDocumentAccessChange = z.input<typeof PublicDocumentAccessChangeSchema>;
export type PublicDocumentGeneralAccessChange = z.input<
  typeof PublicDocumentGeneralAccessChangeSchema
>;
export type DocumentAccessListInput = z.infer<typeof DocumentAccessListInputSchema>;
export type DocumentAccessGetInput = z.infer<typeof DocumentAccessGetInputSchema>;

export type DocumentAccessManagementRefusal = z.infer<typeof DocumentAccessManagementRefusalSchema>;

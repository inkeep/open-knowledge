import * as z from 'zod';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '../cloud-request-headers.ts';
import { CLOUD_ACCOUNT_IMAGE_SOURCES } from '../constants/cloud.ts';
import { DocumentPathSchema } from '../document-path.ts';
import { NotificationSubjectIdSchema } from '../notifications/ids.ts';
import { INBOX_NOTIFICATION_EVENT_NAMES } from '../notifications/registry.ts';
import {
  INVITATION_BRAINS_MAX,
  INVITATION_EMAIL_DELIVERIES,
  MEMBER_ROLES,
  MEMBERSHIP_STATES,
  PUBLIC_BILLING_STATUSES,
  PUBLIC_TRIAL_STATUSES,
  WORKSPACE_ROLES,
} from '../public-api-values.ts';
import { InvitationIdSchema, ResourceIdSchemas, WorkspaceIdSchema } from '../resource-ids.ts';
import { refuseRepeatedEntries } from '../schemas/collection-changes.ts';
import { isPublicApiAnswerObject } from './answer.ts';
import {
  BRAIN_AUDIENCES,
  BRAIN_ROLES,
  BrainAudienceSchema,
  BrainRoleSchema,
} from './brain-permissions.ts';
import {
  BRAIN_ID_ONLY_DESCRIPTION,
  BrainIdOnlySchema,
  BrainIdSchema,
  BrainReferenceSchema,
} from './brain-reference.ts';
import {
  BrainCapabilitiesSchema,
  BrainMemberCapabilitiesSchema,
  WorkspaceMemberCapabilitiesSchema,
} from './capabilities.ts';
import { ERROR_PAGES_URL } from './errors/names.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import { ListTotalCountSchema } from './list-count.ts';
import { PlanIdSchema, PlanPriceSchema, PlanSchema } from './plan-schema.ts';
import { idFormsDescription } from './resource-id-descriptions.ts';
import { EmailDomainSchema, emailDomainSchema, emailSchema } from './string-formats.ts';
import { WorkspaceCapabilitiesSchema } from './workspace-capabilities.ts';

export { AliasSchema } from './alias-schema.ts';
export { booleanQuery } from './boolean-query.ts';
export { BrainRevisionSchema } from './brain-permissions.ts';
export {
  BRAIN_ID_DESCRIPTION,
  BRAIN_ID_ONLY_DESCRIPTION,
  BrainIdOnlySchema,
  BrainIdSchema,
} from './brain-reference.ts';
export { EmailDomainSchema, isEmailDomain } from './string-formats.ts';

export const ClientOutdatedRefusalSchema = z.object({
  reason: z.literal('client-outdated').meta({
    description:
      '`client-outdated` means you need a newer app version to save changes in the cloud.',
  }),
  minAppVersion: z.string().meta({
    description:
      'Minimum app version for cloud writes. Also returned in `openknowledge-min-app-version`.',
  }),
  appVersion: z.string().meta({ description: 'The app version the request declared.' }),
});

export const AccountDeactivatedRefusalSchema = z.object({
  reason: z.literal(CLOUD_AUTH_ERROR.accountDeactivated).meta({
    description: 'This account was deleted. Reactivate it or sign out.',
  }),
});

export const PRINCIPAL_MISMATCH_REASON = 'principal_mismatch';

export const PrincipalMismatchRefusalSchema = z
  .object({
    reason: z.literal(PRINCIPAL_MISMATCH_REASON).meta({
      description: `\`${PRINCIPAL_MISMATCH_REASON}\` means your credentials belong to a different account than \`${CLOUD_REQUEST_HEADER.expectedPrincipalId}\` specifies. The \`${CLOUD_RESPONSE_HEADER.authError}\` header also returns \`${CLOUD_AUTH_ERROR.principalMismatch}\`.`,
    }),
  })
  .meta({
    id: 'PrincipalMismatchRefusal',
    description:
      'The request specified a different account from the signed-in account. No operation ran.',
  });

export {
  DESCRIPTION_MAX_LENGTH,
  DESCRIPTION_TEXT_RULE,
  DescriptionSchema,
} from '../schemas/api/description.ts';
export { NameSchema } from '../schemas/api/name.ts';

const RoleSchema = z.enum(MEMBER_ROLES);

const InvitationWorkspaceRoleSchema = responseEnum(MEMBER_ROLES, {
  description: 'Workspace role granted on acceptance.',
});

export { InvitationIdSchema, WorkspaceIdSchema } from '../resource-ids.ts';

const WORKSPACE_REF_DESCRIPTION =
  'Workspace ID or alias, such as `acme` in `/acme/handbook`. Exact IDs take priority over current and former aliases.';

export const WorkspaceRefSchema = WorkspaceIdSchema.meta({
  description: WORKSPACE_REF_DESCRIPTION,
});

const WORKSPACE_ID_ONLY_DESCRIPTION = 'Workspace ID only, not an alias.';

export const WorkspaceIdOnlySchema = WorkspaceIdSchema.meta({
  description: WORKSPACE_ID_ONLY_DESCRIPTION,
});

const DescribedBrainIdSchema = ResourceIdSchemas.brain.meta({
  description: BRAIN_ID_ONLY_DESCRIPTION,
});

const SharedFileIdSchema = ResourceIdSchemas.document.meta({
  description: `ID of the shared document. ${idFormsDescription('document')}`,
});

export const PAGE_PAGINATION = { cursor: 'cursor', items: 'items', next: 'nextCursor' } as const;

export const PAGE_CURSOR_MAX_LENGTH = 200;
export const PAGE_LIMIT_MAX = 100;
export const PAGE_LIMIT_DEFAULT = 50;

export const CursorSchema = z
  .string()
  .min(1)
  .max(PAGE_CURSOR_MAX_LENGTH)
  .optional()
  .meta({ description: 'Use `nextCursor` from the previous page.' });

export const detailedInputHeaders = z
  .record(z.string(), z.union([z.string(), z.array(z.string()), z.undefined()]))
  .optional();

function parseQueryNumber(value: string | number) {
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
}

export const NonnegativeIntegerQuerySchema = z.preprocess(parseQueryNumber, z.int().min(0));

export function pageLimitSchema(options: {
  minimum?: number;
  maximum: number;
  defaultLimit: number;
  description: string;
}) {
  return z.preprocess(
    parseQueryNumber,
    z
      .int()
      .min(options.minimum ?? 1)
      .max(options.maximum)
      .default(options.defaultLimit)
      .meta({
        description: options.description,
      }),
  );
}

export const LimitSchema = pageLimitSchema({
  maximum: PAGE_LIMIT_MAX,
  defaultLimit: PAGE_LIMIT_DEFAULT,
  description: 'Maximum number of items to return.',
});

export const NextCursorSchema = z.string().nullable().meta({
  description: 'Pass this value as `cursor` for the next page. The last page returns `null`.',
});

import { readingOwnIdFrom } from './own-id.ts';
import { type ReasonOf, reasonMeanings } from './reasons.ts';
import {
  BRAIN_ACCESS_BLOCKED_MEANING,
  REFUSAL_CAUSES,
  refusalRetryableSchema,
} from './refusal-causes.ts';
import {
  type KnownRefusalData,
  type KnownRefusalReason,
  refusalDataSchema,
} from './refusal-reasons.ts';
import { responseEnum } from './response-enum.ts';
import { closedResponseUnion, responseUnion } from './response-union.ts';
import { timestampSchema } from './timestamps.ts';
import { BrainUsageSchema, WorkspaceUsageSchema } from './usage.ts';

export { deprecatedEpochMillisSchema, timestampSchema } from './timestamps.ts';

export const ClientErrorSchema = z
  .object({
    code: z.string().meta({
      description: `Stable kebab-case machine code from the [error list](${ERROR_PAGES_URL}). For a refused /v1 call it is the answer's cause code in kebab case, such as \`plan-limit\` for \`PLAN_LIMIT\`, or, when the answer's code names the HTTP error, the name in the answer's \`data.type\`, such as \`doc-not-found\`, also on a 401, 429, 503, timeout or cancellation, whose \`retryable\` and message still follow that status. A cause code this build does not know gets its kind, such as \`conflict\`. An answer from an earlier server with no type gets the name for its \`reason\`, on a 404 the name for its \`data.resource\`, such as \`doc-not-found\`, or else its kind, such as \`not-found\`, \`conflict\` or \`internal\`; other codes name the step that failed.`,
    }),
    message: z.string().meta({ description: 'What happened and what to do next.' }),
    retryable: z.boolean().optional().meta({
      description: 'True when running the same call again can succeed.',
    }),
    status: z.number().int().optional().meta({
      description:
        'The HTTP status a refused /v1 call answered with, also for a code this build does not recognize, or 400 when the connection refused the arguments before sending the call. MCP tools send it only with that refusal’s own `code`, never with a connection code such as `api-unavailable`.',
    }),
    reference: z.string().optional().meta({
      description:
        'The request ID the server logged an unexpected failure under, sent with `internal` when the API gave one. Give it to the user to quote when reporting the failure.',
    }),
    data: z.record(z.string(), z.unknown()).optional().meta({
      description:
        'The `data` a declared /v1 error carries, such as its `reason`; absent for other errors.',
    }),
  })
  .meta({
    description:
      'The `error` an MCP tool result and a CLI command print. A /v1 HTTP call answers errors as `{ code, message, data }` with the HTTP status; MCP tools and CLI commands relay that as this object, with a kebab-case `code` and `data` inside `error`.',
  });

export const WORKSPACE_DIRECTORY_IMAGE_MAX_LENGTH = 2048;

export const httpsImageUrl = z
  .url({ protocol: /^https$/ })
  .max(WORKSPACE_DIRECTORY_IMAGE_MAX_LENGTH);

const httpsImageUrlSchema = httpsImageUrl.nullable();

const SIGN_IN_PICTURE_TEXT = 'Google and GitHub sign-ins refresh it.';

const NO_SIGN_IN_PICTURE_TEXT =
  'the last sign-in gave none (Microsoft and email-only never do) or the URL is invalid';

export const profileImageSchema = (whose: string) =>
  httpsImageUrlSchema.meta({
    description: `HTTPS URL of ${whose} profile picture, up to ${WORKSPACE_DIRECTORY_IMAGE_MAX_LENGTH} characters. ${SIGN_IN_PICTURE_TEXT} \`null\` if it is hidden, or ${NO_SIGN_IN_PICTURE_TEXT}.`,
  });

export const MeSchema = z
  .object({
    userId: z.string().meta({ description: 'Identifier of the signed-in user.' }),
    name: z.string().meta({
      description:
        'Display name set with `me_update`. By default, each Google, GitHub or Microsoft sign-in refreshes the name. Email-only accounts use the sign-up name or email address.',
    }),
    email: emailSchema('Email address of the signed-in user.'),
    createdAt: timestampSchema(
      'Account creation time. An account added to a workspace can predate its first sign-in.',
    ),
    image: profileImageSchema('your'),
    imageSource: responseEnum(CLOUD_ACCOUNT_IMAGE_SOURCES)
      .nullable()
      .meta({
        description: `\`sign_in\` shows your sign-in picture and \`default\` your initial; switch with \`me_update\`. This and \`image\` are \`null\` if ${NO_SIGN_IN_PICTURE_TEXT}. For unknown values, show \`image\` as returned.`,
      }),
    companyDomain: EmailDomainSchema.nullable().meta({
      description:
        'Verified Google Workspace domain, such as `acme.com`, for approving company access or joining workspaces. Only a Google sign-in with a verified email and matching hosted domain sets it; `null` for personal Google accounts and secondary domains.',
    }),
    deactivatedAt: timestampSchema('When the account was deactivated.').nullable().meta({
      description:
        'When the account was deactivated, as an ISO 8601 UTC timestamp; `null` for an active account.',
    }),
  })
  .meta({ id: 'Me', description: 'The signed-in account.' });

export const AccountReactivationSchema = MeSchema.extend({
  leftWorkspaces: z
    .array(
      z.object({
        workspaceId: WorkspaceIdSchema,
        name: z.string().meta({ description: 'Workspace display name.' }),
      }),
    )
    .meta({
      description:
        'Team workspaces that still exist and must invite you again. Excludes Guest access. Empty if you deactivated your account outside Profile settings.',
    }),
}).meta({
  id: 'AccountReactivation',
  description: 'The reactivated account and the workspaces you left when you deactivated it.',
});

export const WorkspaceTrialSchema = z
  .object({
    status: responseEnum(PUBLIC_TRIAL_STATUSES, {
      description:
        '`active` means the trial is running, even with a subscription. Billing starts after the trial. `left` means an Owner ended it early. The workspace can resume it until `endsAt`.',
    }),
    planId: PlanIdSchema.meta({ description: 'The plan this trial grants or restores.' }),
    endsAt: z.iso.datetime().meta({
      description: 'Trial end date and deadline for resuming a trial that ended early.',
    }),
  })
  .meta({ id: 'WorkspaceTrial', description: 'A free trial of a workspace.' });

const WorkspaceNextChargeSchema = z
  .object({
    dueAt: z.iso.datetime().meta({
      description:
        'Next invoice date, at the end of the trial or billing period. Stripe attempts payment about an hour later.',
    }),
    amount: z.number().int().nonnegative().nullable().meta({
      description:
        'Estimated cost before prorations and tax, in the smallest unit of `currency`, from the price and quantity in force on the charge date; `null` for grouped or variable pricing or when that price or schedule is unavailable.',
    }),
    currency: z.string().nullable().meta({
      description:
        'Lowercase ISO currency code, such as `usd`. Returns `null` when `amount` is `null`.',
    }),
  })
  .meta({ id: 'WorkspaceNextCharge', description: 'The next charge of a subscription.' });

const WorkspaceSubscriptionSchema = z
  .object({
    status: responseEnum(PUBLIC_BILLING_STATUSES, {
      description:
        '`subscribed` includes free trials. For `past_due`, ask an Owner to update payment details. Stripe may retry the charge. The workspace keeps its plan while payment is overdue. Treat unknown statuses as subscribed.',
    }),
    endsAt: z.iso.datetime().nullable().meta({
      description:
        'Scheduled cancellation date, or `null` for a renewing subscription. If cancellation occurs after another renewal, `nextCharge` includes that renewal.',
    }),
    price: PlanPriceSchema.nullable().optional().meta({
      description:
        'Subscription price and billing period from the latest saved Stripe details. The price can differ from current offers. Returns `null` for incomplete details or billing periods other than monthly or yearly. Only Owners with `capabilities.manageBilling` receive this field.',
      'x-openknowledge-omitted-when': 'not_permitted',
    }),
    nextCharge: WorkspaceNextChargeSchema.nullable().optional().meta({
      description:
        'Next charge per the latest Stripe details; `null` if the subscription ends first, payment is overdue or details are missing. When the bill’s schedule or price cannot be verified, `amount` and `currency` are `null`. Only Owners with `capabilities.manageBilling` receive it.',
      'x-openknowledge-omitted-when': 'not_permitted',
    }),
  })
  .meta({
    id: 'WorkspaceBilling',
    description: 'The subscription that pays for the workspace plan.',
  });

export const WorkspaceBillingSchema = WorkspaceSubscriptionSchema.nullable().meta({
  description:
    'Current subscription from saved Stripe details. Returns `null` when no subscription is in effect. If billing details are unavailable, `workspaces_list` and `workspaces_get` without `includeUsage` also return `null`, even for paid workspaces.',
});

export const WorkspaceFieldsSchema = z.object({
  id: WorkspaceIdSchema,
  name: z.string().meta({ description: 'Workspace display name.' }),
  alias: z.string().meta({
    description: 'Workspace alias used in URLs.',
    examples: ['acme'],
  }),
  description: z.string().meta({
    description: 'One-line description written by an Owner or Admin. Empty if unset.',
    examples: ['Product, design and engineering notes for the Acme team'],
  }),
  createdAt: timestampSchema('When the workspace was created.'),
  updatedAt: z.iso.datetime().nullable().meta({
    description:
      'Last change to the workspace name, description, membership, roles, Guests or deletion request. Starts at `createdAt` and excludes plan, trial, billing and brain changes. If `null`, the last update time is unknown. Do not substitute `createdAt`.',
  }),
  role: z.string().meta({
    description: 'Your workspace role.',
  }),
  plan: PlanSchema,
  trial: WorkspaceTrialSchema.nullable().meta({
    description: 'Current trial or one you can resume. Returns `null` if neither applies.',
  }),
  billing: WorkspaceBillingSchema,
  basePlanId: PlanIdSchema.nullable().meta({
    description:
      'ID of the free plan that takes effect after the trial or subscription. Look it up with `plans_get`. If `null`, the workspace becomes read-only at expiration and ending the trial early returns `no_free_plan`.',
  }),
  capabilities: WorkspaceCapabilitiesSchema,
  usage: WorkspaceUsageSchema.optional().meta({
    description:
      'Storage totals and brain count against plan limits, by measure ID, with `includeUsage=true`. Over `documentStorage` blocks creating and importing documents, over `assetStorage` adding assets; reading, editing, commenting and deleting still work.',
  }),
});

const workspaceKindDescription =
  'Only `team` workspaces support invitations and company access. The kind is permanent, even if billing changes.';

export const PersonalWorkspaceSchema = WorkspaceFieldsSchema.extend({
  kind: z.literal('personal').meta({ description: workspaceKindDescription }),
}).meta({
  id: 'PersonalWorkspaceDetails',
  description: 'A Personal workspace, including your role, available actions and plan.',
});

export const TeamWorkspaceSchema = WorkspaceFieldsSchema.extend({
  kind: z.literal('team').meta({ description: workspaceKindDescription }),
}).meta({
  id: 'TeamWorkspace',
  description: 'A Team workspace, including your role, available actions and plan.',
});

export const WorkspaceSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [PersonalWorkspaceSchema, TeamWorkspaceSchema]),
  {
    id: 'Workspace',
    description:
      'Workspace details, including your role, available actions and plan. Check `kind` for the workspace type.',
  },
);

export const MembershipStateSchema = responseEnum(MEMBERSHIP_STATES, {
  id: 'MembershipState',
  description:
    '`applied` means your role is active. For `pending` or an unknown status, wait until the workspace appears in `workspaces_list` before using the new role.',
});

export const WorkspaceCreatedSchema = z
  .object({
    workspace: WorkspaceSchema,
    membershipState: MembershipStateSchema,
  })
  .meta({
    id: 'WorkspaceCreated',
    description:
      'The workspace you created, as `workspaces_get` returns it, and the status of your ownership.',
  });

export const WorkspacePageSchema = z.object({
  items: z.array(WorkspaceSchema).meta({ description: 'Workspaces on this page.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const UserIdSchema = z.string().min(1).max(200).meta({ description: 'User identifier.' });

export const UserSchema = z
  .object({
    userId: UserIdSchema.meta({ description: 'Registry user ID.' }),
    name: z.string().meta({
      description: 'Display name, or `""` if unset. Remains available after the person leaves.',
    }),
    image: httpsImageUrlSchema.meta({
      description: `Profile picture URL (HTTPS, up to ${WORKSPACE_DIRECTORY_IMAGE_MAX_LENGTH} characters), or \`null\` if unavailable.`,
    }),
    email: z.string().meta({
      description: 'The account’s email. Never returned to a signed-out caller.',
    }),
  })
  .meta({ id: 'User', description: 'A person with an account.' });

export type User = z.infer<typeof UserSchema>;

export const ActorSchema = z
  .object({
    name: z.string().meta({
      description:
        'Software that made the change, such as `Claude` or `Codex`. Software we don’t recognize shows the name it sent, without a trailing `(via mcp-remote …)` note. Automatic changes show `OpenKnowledge`, unnamed agents `Agent`.',
    }),
  })
  .meta({
    id: 'Actor',
    description: 'Software that made a change, for a person or on its own.',
  });

export type Actor = z.infer<typeof ActorSchema>;

export const WriterCreditSchema = z
  .object({
    createdBy: UserSchema.nullable().meta({
      description:
        'Person credited with the change, or `null` for an automatic change or a missing author.',
    }),
    actor: ActorSchema.nullable().meta({
      description:
        'Returns `null` for a direct edit by a person, or when the change recorded no writer.',
    }),
  })
  .meta({
    id: 'WriterCredit',
    description: 'The person and any software responsible for a change.',
  });

export type WriterCredit = z.infer<typeof WriterCreditSchema>;

export const BrainOwnersSchema = z.array(UserSchema).meta({
  description:
    'Current Owners. Can be empty if the last Owner left the workspace. For a newly created brain with status `pending`, check `brains_get` after setup.',
});

export const BrainDeliveriesSchema = z.array(
  z.object({
    deliveryId: z.string(),
    projectId: BrainIdSchema,
    status: z.enum(['succeeded', 'pending', 'failed']),
  }),
);

export const BrainShareRoleSchema = BrainRoleSchema.exclude(['owner']).meta({
  description:
    'Viewers can read content while signed in. They see thread anchors in synced documents but no comments, counts or notifications. Editors can also comment, edit and share with active workspace members.',
});

export const BrainMemberRoleSchema = BrainRoleSchema.meta({
  description:
    'Viewers read content, with thread anchors in synced documents but no comments, counts or notifications. Editors also comment, edit and share with active members. Owners also change access, manage Owners and delete the brain.',
});

export const brainAssignments = <Role extends z.ZodType>(role: Role) =>
  z
    .array(z.strictObject({ userId: UserIdSchema, role }))
    .max(1000)
    .refine(
      (members) => new Set(members.map((entry) => entry.userId)).size === members.length,
      'Each person can appear once',
    );

export const BrainMemberAdditionInputShape = {
  members: brainAssignments(BrainMemberRoleSchema).min(1).meta({
    description:
      'Include each workspace member at most once. Set `role` to `viewer`, `editor` or `owner`.',
  }),
};

const _brainMemberWriteReasons = {
  members_ineligible:
    'The people in `userIds` aren’t active workspace members. Update the member list before retrying.',
  last_owner: 'The change would leave the brain without an Owner. Assign another Owner first.',
  brain_access_blocked: BRAIN_ACCESS_BLOCKED_MEANING,
} as const;

const _BRAIN_MEMBER_ROW_REASONS =
  'lists the same reasons as `capabilities` in `brains_members_list` for `last_owner`. The first matches `reason`.';

export const BrainMembershipChangeSchema = z.object({
  projectId: BrainIdSchema,
  deliveries: BrainDeliveriesSchema,
});

export const PublicBrainMembershipChangeSchema = z
  .object({
    brainId: BrainIdSchema,
  })
  .meta({
    id: 'BrainMembershipChange',
    description: 'The brain whose membership was updated.',
  });

export function publicBrainMembershipChange<
  T extends {
    readonly projectId: string;
    readonly deliveries: z.infer<typeof BrainDeliveriesSchema>;
  },
>(change: T): Omit<T, 'projectId' | 'deliveries'> & { brainId: string } {
  const { projectId, deliveries: _deliveries, ...rest } = change;
  return { ...rest, brainId: projectId };
}

export const WorkspaceSubscriptionCancelledSchema = z
  .strictObject({
    ...problemTypeField,
    subscriptionCancelled: z.literal(true).meta({
      description:
        'Workspace deletion failed after Stripe canceled the subscription without a refund. Retrying won’t cancel or charge again.',
    }),
  })
  .meta({
    id: 'WorkspaceSubscriptionCancelled',
    description:
      'Deletion failed after cancellation. Correct the request and send it again to finish deleting the workspace.',
  });

export const WorkspaceDeletionFailedSchema = z
  .strictObject({
    ...problemTypeField,
    reason: z.literal('deletion_failed').meta({
      description:
        'Deletion failed after Stripe canceled the subscription. Contact support@inkeep.com to finish deleting the workspace.',
    }),
    subscriptionCancelled: z.literal(true).meta({
      description:
        'Stripe already canceled the subscription without a refund. Retrying won’t cancel or charge again.',
    }),
    retryable: z.literal(false).meta({
      description: 'Sending the same request unchanged cannot succeed.',
    }),
  })
  .meta({
    id: 'WorkspaceDeletionFailed',
    description: 'The subscription was canceled but the workspace wasn’t deleted.',
  });

export const BrainAliasTakenSchema = REFUSAL_CAUSES.alias_taken;

export const WorkspaceDeletionReceiptSchema = z
  .strictObject({
    workspaceId: WorkspaceIdSchema.meta({
      description: 'ID of the deleted workspace. Include this ID when contacting support.',
    }),
    requestedAt: z.iso.datetime().meta({ description: 'When the workspace was deleted.' }),
  })
  .meta({
    id: 'WorkspaceDeletionReceipt',
    description: 'The deleted workspace, shown only to the person who deleted it.',
  });

const WORKSPACE_ROLE_DESCRIPTION =
  'Owners and Admins manage workspace settings and members. Owners can also manage other Owners. Workspace roles alone don’t grant access to individual brains. Members can use any brain they have access to.';

export const WorkspaceRoleSchema = z.enum(WORKSPACE_ROLES).meta({
  description: WORKSPACE_ROLE_DESCRIPTION,
});

export const WorkspaceMemberSchema = UserSchema.extend({
  email: emailSchema('Email address of the person.'),
  role: responseEnum(WORKSPACE_ROLES).nullable().meta({
    description:
      'Highest assigned role, including pending additions. Former members retain their last role here. `null` means no role is recorded.',
  }),
  status: responseEnum(['active', 'removed'], {
    description:
      '`active` means the person has an active account and membership. `removed` covers departures, removals and deactivations without distinguishing them. This status updates immediately, even if access changes are pending.',
  }),
  removedAt: z.iso.datetime().nullable().meta({
    description: 'When the person left or lost membership. Returns `null` for active members.',
  }),
  createdAt: timestampSchema('First join date. Rejoining preserves this timestamp.'),
  updatedAt: z.iso.datetime().nullable().meta({
    description:
      'Most recent join, role change or departure, including account deactivation. Starts at `createdAt`. If `null`, the update time is unknown. Do not substitute `createdAt`.',
  }),
  capabilities: WorkspaceMemberCapabilitiesSchema.meta({
    description:
      'What you can do to this member; pending changes come before role limits. You cannot remove yourself (use `workspaces_leave`), former or pending members. Removing a sole brain Owner also needs `can_remove_owners`, which this does not report.',
  }),
}).meta({
  id: 'WorkspaceMember',
  description: 'A current or former workspace member.',
});

export const WorkspaceMemberRemovedSchema = WorkspaceMemberSchema.extend({
  takenOverBrains: z.array(BrainReferenceSchema).meta({
    description:
      'Brains where you became an Owner because the removed person was the only Owner, including Restricted brains. Empty if no ownership changed or you repeated a successful removal.',
  }),
}).meta({
  id: 'WorkspaceMemberRemoved',
  description:
    'The removed member, as `workspaces_members_get` returns them, and any brains where you became an Owner.',
});

export const WorkspaceMemberPageSchema = z.object({
  items: z.array(WorkspaceMemberSchema).meta({ description: 'The people on this page.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

const _WORKSPACE_MEMBER_MEANINGS = reasonMeanings('workspaceMember');

export const WorkspaceDepartureSchema = z.object({ workspaceId: WorkspaceIdSchema }).meta({
  id: 'WorkspaceDeparture',
  description:
    'The workspace you left. Access can take a moment to end. Previously signed file links remain usable until they expire, up to 60 minutes.',
});

export const BrainLeaveRefusalSchema = refusalDataSchema({
  id: 'BrainLeaveRefusal',
  description: 'Why you couldn’t leave the brain.',
  reasons: {
    last_owner: 'You’re the last Owner. Assign another Owner before leaving.',
    brain_access_blocked: BRAIN_ACCESS_BLOCKED_MEANING,
  },
});

const InvitationBrainSchema = z.object({
  brainId: BrainIdSchema,
  role: responseEnum(['editor', 'viewer'], { description: 'Viewer or Editor brain assignment.' }),
});
const INVITATION_BRAINS_DESCRIPTION = 'Selected brains. Access starts only after acceptance.';

const InvitationBrainsSchema = z
  .array(InvitationBrainSchema)
  .meta({ id: 'InvitationBrains', description: INVITATION_BRAINS_DESCRIPTION });

const InvitationStatusSchema = z.string().meta({
  description:
    'Only `pending` invitations can be accepted; unanswered ones become `expired` after `expiresAt`. Joining another way can mark it `accepted` without its role or brains. Revocation, removal or a reduced selected role cancels it, and the status does not say which.',
});

const InvitationExpirySchema = z.iso
  .datetime()
  .meta({ description: 'When the invitation stops being acceptable.' });

export const InvitationCreationInputShape = {
  email: z
    .email()
    .toLowerCase()
    .meta({ description: 'Email address to invite. It is stored lowercased.' }),
  workspaceRole: RoleSchema.default('member').meta({
    description: 'Workspace role granted on acceptance.',
  }),
  brains: z
    .array(
      z.strictObject({
        brainId: DescribedBrainIdSchema,
        role: BrainShareRoleSchema.meta({
          description:
            'Viewer or Editor access granted on acceptance. The inviter must retain sharing permission. To grant Owner access, use `brains_members_add` or `brains_members_update`.',
        }),
      }),
    )
    .max(INVITATION_BRAINS_MAX)
    .refine(
      (assignments) =>
        new Set(assignments.map((brain) => brain.brainId)).size === assignments.length,
      'Duplicate brain assignments',
    )
    .default([])
    .meta({
      description:
        'Direct roles offered for specific brains. These require brain role enforcement. Workspace membership alone does not grant direct roles.',
    }),
};

export type InvitationCreationBody = z.output<z.ZodObject<typeof InvitationCreationInputShape>>;

export const InvitationBrainChangesSchema = z
  .strictObject({
    set: z
      .array(
        z.strictObject({
          brainId: DescribedBrainIdSchema,
          role: BrainShareRoleSchema.meta({
            description: 'Invitations can offer Viewer or Editor access only.',
          }),
        }),
      )
      .max(INVITATION_BRAINS_MAX)
      .optional()
      .meta({
        description:
          'Set roles for individual brains. New selections go at the end. Existing selections keep their positions.',
      }),
    remove: z.array(DescribedBrainIdSchema).max(INVITATION_BRAINS_MAX).optional().meta({
      description: 'Remove these brains from the offer. Missing selections are ignored.',
    }),
  })
  .superRefine((changes, context) => {
    const set = changes.set?.map((entry) => entry.brainId) ?? [];
    const remove = changes.remove ?? [];
    if (set.length + remove.length === 0)
      context.addIssue({ code: 'custom', message: 'Name at least one brain to set or remove' });
    refuseRepeatedEntries(context, 'brain', ['set', set], ['remove', remove]);
  })
  .meta({
    description: `Updates selected roles and preserves the rest. If the result exceeds ${INVITATION_BRAINS_MAX} brains, the request returns \`409\` without changing the invitation.`,
  });
export type InvitationBrainChanges = z.output<typeof InvitationBrainChangesSchema>;

export const InvitationCreationRefusalSchema = refusalDataSchema({
  id: 'InvitationCreationRefusal',
  description: 'Why not created.',
  reasons: {
    invitation_limit:
      '`limit` says which (`workspace`, `email`, `inviter` or `guest_lookups`); wait until `retryAt`.',
    already_invited: 'managers get its `invitationId` to resend.',
    recipient_is_member: 'change their access instead.',
    recipient_is_guest:
      'share with `brains_documents_access_add` and their `userId`; failed invitations count toward `guest_lookups`.',
  },
});

export const InvitationAcceptanceRefusalSchema = refusalDataSchema({
  id: 'InvitationAcceptanceRefusal',
  description: 'Why it failed.',
  reasons: {
    invitation_unusable: 'get a new invitation.',
    busy: 'retry shortly.',
    administrator_required: 'ask an Admin.',
    seat_payment_failed: 'Owner must fix payment.',
    seat_billing_blocked: 'Owner must call support.',
    brain_access_blocked: 'earlier access update failed; contact support.',
    brain_setting_up: 'retry shortly.',
    workspace_membership_limit: 'leave another workspace.',
  },
});

export const MemberInvitationRefusalSchema = z
  .strictObject({
    ...problemTypeField,
    reason: z.enum(['outside_company_domains']).meta({
      description:
        'Members can only invite people at their own approved company domain. Ask an Owner or Admin to send this invitation.',
    }),
  })
  .meta({
    id: 'MemberInvitationRefusal',
    description: 'Why a member could not send this invitation.',
  });

export type MemberInvitationRefusal = z.infer<typeof MemberInvitationRefusalSchema>;

export const InvitationResendLimitSchema = z
  .object({
    reason: z.literal('invitation_limit').meta({
      description: 'The hourly resend limit was reached.',
    }),
    limit: z.enum(['email_resends', 'inviter_resends']).meta({
      description:
        '`email_resends` applies to this address in the current workspace. `inviter_resends` applies to your resends across all workspaces. The hour begins with the first counted resend.',
    }),
    maximum: z.number().int().meta({ description: 'Resends allowed in one hour.' }),
    retryAt: z.iso.datetime().meta({
      description: 'When the hourly limit resets.',
    }),
    retryable: refusalRetryableSchema('invitation_limit'),
  })
  .meta({
    id: 'InvitationResendLimit',
    description: 'The hourly resend limit was reached. Wait until `retryAt`.',
  });

export type InvitationResendLimit = z.output<typeof InvitationResendLimitSchema>;

export const BillingUpdatingSchema = z
  .object({
    reason: z.literal('billing_updating').meta({
      description: 'Billing details are updating. Follow `Retry-After`.',
    }),
  })
  .meta({
    id: 'BillingUpdating',
    description: 'Plan limits and write access depend on a pending billing update.',
  });

export const PermissionChangePendingSchema =
  REFUSAL_CAUSES['membership_pending' satisfies ReasonOf<'unavailable'> & KnownRefusalReason];

export function orPermissionChangePending<const Schema extends z.ZodType>(
  schema: Schema,
  meta: { readonly id: string; readonly description: string },
) {
  return z.union([schema, PermissionChangePendingSchema]).meta(meta);
}

export const PlanLimitSchema = REFUSAL_CAUSES.plan_limit;

export type PlanLimit = z.output<typeof PlanLimitSchema>;

export const WorkspaceReadOnlySchema = REFUSAL_CAUSES.workspace_read_only;

export type WorkspaceReadOnly = z.output<typeof WorkspaceReadOnlySchema>;

export type SeatRefusal = KnownRefusalData<'seat_payment_failed' | 'seat_billing_blocked'>;

export const SeatBillingUnavailableSchema = z
  .object({
    reason: z.literal('seat_billing_unavailable').meta({
      description:
        'You haven’t joined yet. Retrying won’t charge the workspace twice for the same seat.',
    }),
    retryable: z.literal(true).meta({
      description: 'You can retry after the delay in `Retry-After`.',
    }),
  })
  .meta({
    id: 'SeatBillingUnavailable',
    description: 'Seat billing couldn’t finish. The invitation remains valid.',
  });

export type SeatBillingUnavailable = z.output<typeof SeatBillingUnavailableSchema>;

export const BillingUpdatingOrPendingSchema = orPermissionChangePending(BillingUpdatingSchema, {
  id: 'BillingUpdatingOrPermissionChangePending',
  description: 'A billing or permission update is still in progress.',
});

export const BillingSessionSchema = z
  .object({
    url: z.url().meta({
      description:
        'Open this short-lived Stripe link immediately in the same browser. Anyone with the link can manage the subscription. Never log, store or share it.',
    }),
  })
  .meta({ id: 'BillingSession', description: 'A Stripe-hosted billing page for the workspace.' });

export const InvitationEmailDeliverySchema = responseEnum(INVITATION_EMAIL_DELIVERIES, {
  id: 'InvitationEmailDelivery',
  description:
    '`sent`: the email provider accepted it. `failed`: rejected or no answer, not retried. `off`: emails are disabled. Other values: uncertain. Unless `sent`, share `invitationUrl` or resend later.',
});

const invitationKindDescription =
  'Whether the invitation offers workspace membership or document access.';

export const WorkspaceInvitationCreationSchema = z
  .strictObject({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    invitationUrl: z.url().meta({
      description: 'Browser link the invited person opens to review and accept.',
      examples: ['https://example.com/invitations/opaque'],
    }),
    expiresAt: InvitationExpirySchema,
    emailDelivery: InvitationEmailDeliverySchema,
  })
  .meta({ id: 'WorkspaceInvitationCreation', description: 'The created workspace invitation.' });

export const WorkspaceInvitationSchema = z
  .strictObject({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    email: emailSchema('Invited email address, lowercased.'),
    workspaceRole: InvitationWorkspaceRoleSchema,
    status: InvitationStatusSchema,
    createdAt: z.iso.datetime().meta({ description: 'When the invitation was created.' }),
    expiresAt: InvitationExpirySchema,
    brains: InvitationBrainsSchema,
  })
  .meta({
    id: 'WorkspaceInvitation',
    description: 'An invitation the workspace sent, as its administrators see it.',
  });

export const FileInvitationManagementSchema = z
  .strictObject({
    kind: z.literal('document').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    workspaceId: WorkspaceIdSchema,
    brainId: BrainIdSchema,
    documentId: SharedFileIdSchema,
    email: emailSchema('Invited email address, lowercased.'),
    role: responseEnum(['viewer'], { description: 'Document role granted on acceptance.' }),
    status: InvitationStatusSchema,
    createdAt: z.iso.datetime().meta({ description: 'When the invitation was created.' }),
    expiresAt: InvitationExpirySchema,
  })
  .meta({
    id: 'DocumentInvitationManagement',
    description: 'A document invitation managed through the unified invitation API.',
  });

const invitationKinds = z.discriminatedUnion('kind', [
  FileInvitationManagementSchema,
  WorkspaceInvitationSchema,
]);

export const InvitationSchema = closedResponseUnion(invitationKinds, {
  id: 'Invitation',
  description:
    'An invitation to a document or to a workspace. `kind` says which, and so which fields it carries.',
});

export const InvitationCreationSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    FileInvitationManagementSchema.extend({
      invitationUrl: z.url().meta({
        description: 'Recipient-bound link containing a secret token. Do not log or publish it.',
      }),
      emailSent: z.boolean().meta({ description: 'Whether the email provider accepted delivery.' }),
    }).meta({ id: 'DocumentInvitationCreation', description: 'The created document invitation.' }),
    WorkspaceInvitationCreationSchema,
  ]),
);

const InvitedBySchema = UserSchema.meta({
  description: 'The person who most recently sent, resent or changed the invitation.',
});

const InvitationUpdatedAtSchema = z.iso.datetime().meta({
  description: 'When the invitation last changed, or when it was created if unchanged.',
});

const SentWorkspaceInvitationSchema = z
  .strictObject({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    workspaceId: WorkspaceIdSchema,
    email: emailSchema('Invited email address, lowercased.'),
    role: InvitationWorkspaceRoleSchema,
    workspaceRole: InvitationWorkspaceRoleSchema.meta({ description: 'Same as role.' }),
    status: InvitationStatusSchema,
    invitedBy: InvitedBySchema,
    createdAt: z.iso.datetime().meta({ description: 'When the invitation was created.' }),
    updatedAt: InvitationUpdatedAtSchema,
    expiresAt: InvitationExpirySchema,
    brains: InvitationBrainsSchema,
  })
  .meta({
    id: 'SentWorkspaceInvitation',
    description: 'A workspace invitation, as the workspace that sent it sees it.',
  });

const SentDocumentInvitationSchema = FileInvitationManagementSchema.extend({
  updatedAt: InvitationUpdatedAtSchema,
  invitedBy: InvitedBySchema,
}).meta({
  id: 'SentDocumentInvitation',
  description: 'A document invitation, as the workspace that sent it sees it.',
});

export const SentInvitationSchema = responseUnion(
  z.discriminatedUnion('kind', [SentWorkspaceInvitationSchema, SentDocumentInvitationSchema]),
  {
    id: 'SentInvitation',
    description:
      'An invitation the workspace sent, to the workspace or to one document. `kind` says which. Keep invitations of unfamiliar kinds without offering actions for them.',
  },
);

export const InvitationResendSchema = responseUnion(
  z.discriminatedUnion('kind', [
    SentWorkspaceInvitationSchema.extend({
      invitationUrl: z.url().meta({
        description: 'Browser link the invited person opens to review and accept.',
        examples: ['https://example.com/invitations/opaque'],
      }),
      emailDelivery: InvitationEmailDeliverySchema,
    }).meta({ id: 'WorkspaceInvitationResend', description: 'The resent workspace invitation.' }),
    SentDocumentInvitationSchema.extend({
      invitationUrl: z.url().meta({
        description:
          'Recipient-bound link containing a new secret token that replaces the old one. Do not log or publish it.',
      }),
      emailDelivery: InvitationEmailDeliverySchema,
    }).meta({ id: 'DocumentInvitationResend', description: 'The resent document invitation.' }),
  ]),
  {
    id: 'InvitationResend',
    description:
      'The resent invitation, with its link and the email outcome. Reads of the invitation never return the link.',
  },
);

export const InvitationKindSchema = z.enum(['workspace', 'document', 'all']).meta({
  description: 'Workspace membership, document-only access, or both kinds.',
});
export const InvitationListFilterShape = {
  kind: InvitationKindSchema.optional(),
  status: z
    .enum(['pending', 'accepted', 'declined', 'canceled', 'expired'])
    .optional()
    .meta({ description: 'Limit the list to this invitation state.' }),
  brainId: BrainIdOnlySchema.optional(),
  documentId: ResourceIdSchemas.document.optional().meta({
    description: `Limit the list to invitations for this document. ${idFormsDescription('document')}`,
  }),
};

export const WorkspaceInvitationCreationInputSchema = z.strictObject({
  workspaceId: WorkspaceRefSchema,
  kind: z.literal('workspace').meta({ description: invitationKindDescription }),
  ...InvitationCreationInputShape,
});

export const UnifiedInvitationCreationInputSchema = z.discriminatedUnion('kind', [
  WorkspaceInvitationCreationInputSchema.meta({
    id: 'WorkspaceInvitationCreationRequest',
    description: 'An invitation to join the workspace, with the role and brains it offers.',
  }),
  z
    .strictObject({
      workspaceId: WorkspaceRefSchema,
      kind: z.literal('document').meta({ description: invitationKindDescription }),
      brainId: BrainIdOnlySchema,
      documentId: SharedFileIdSchema,
      email: z
        .email()
        .max(320)
        .toLowerCase()
        .meta({ description: 'Email address to invite. It is stored lowercased.' }),
      role: z.enum(['viewer']).meta({ description: 'Document role granted on acceptance.' }),
    })
    .meta({
      id: 'DocumentInvitationCreationRequest',
      description: 'An invitation to one shared document, with the document role it grants.',
    }),
]);

export const InvitationRecipientInputSchema = z.strictObject({
  invitationId: InvitationIdSchema,
  token: z.string().min(32).max(200).optional().meta({
    description:
      'Private token from the recipient’s email link. Required to view a document invitation. Optional for the verified recipient to accept it.',
  }),
});

export const WorkspaceInvitationPageSchema = z.object({
  items: z
    .array(WorkspaceInvitationSchema)
    .meta({ description: 'Invitations on this page, newest first.' }),
  nextCursor: NextCursorSchema,
});

export const InvitationPageSchema = z.object({
  items: z
    .array(
      responseUnion(invitationKinds, {
        id: 'ListedInvitation',
        description:
          'An invitation in a workspace or brain. Keep invitations of unfamiliar kinds without offering actions for them.',
      }),
    )
    .meta({ description: 'Invitations on this page.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const SentInvitationPageSchema = InvitationPageSchema.extend({
  items: z.array(SentInvitationSchema).meta({ description: 'Invitations on this page.' }),
});

const InvitationWorkspaceNameSchema = z
  .string()
  .meta({ description: 'Display name of the inviting workspace.' });

const EMAIL_NAME_RULE =
  'Also `null` when the email uses a generic phrase: over 120 characters, a link or address, or control, line or paragraph separator, bidirectional, `U+200B`, `U+FEFF` or stray tag characters.';

export const InvitationPreviewSchema = z
  .object({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    email: emailSchema(
      'Invited email address, lowercased, so a person can tell whether to sign in with it or ask for an invitation to another address.',
    ),
    workspaceRole: InvitationWorkspaceRoleSchema,
    status: InvitationStatusSchema,
    expiresAt: InvitationExpirySchema,
    workspaceName: z
      .string()
      .nullable()
      .meta({
        description: `Display name of the inviting workspace. ${EMAIL_NAME_RULE}`,
      }),
    inviterName: z
      .string()
      .nullable()
      .meta({
        description: `Display name of the person who sent the invitation. ${EMAIL_NAME_RULE}`,
      }),
  })
  .meta({
    id: 'InvitationPreview',
    description:
      'Workspace invitation preview with the recipient email, offered role, workspace, inviter and current status.',
  });

export const FileInvitationPreviewSchema = z
  .object({
    kind: z.literal('document').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    email: emailSchema(
      'The invited email address, lowercased. Only that verified account can accept.',
    ),
    status: z.string().meta({
      description:
        'Only `pending` invitations can be accepted. Invitations expire after `expiresAt`. Revoking the invitation, transferring its brain or deleting the workspace sets the status to `canceled` without specifying the cause.',
    }),
    expiresAt: InvitationExpirySchema,
    inviterName: z
      .string()
      .nullable()
      .meta({
        description: `Display name of the person who shared the document. ${EMAIL_NAME_RULE}`,
      }),
    documentTitle: z
      .string()
      .nullable()
      .meta({
        description: `Document name; \`null\` unless pending, with the document and brain ready. ${EMAIL_NAME_RULE}`,
      }),
    viewer: z.string().meta({
      description:
        '`signed-out` means no active session. `recipient` means the signed-in account has the invited, verified email. Treat unverified accounts and unknown values as `other-account`.',
    }),
  })
  .meta({
    id: 'DocumentInvitationPreview',
    description:
      'Preview of the document invitation and whether you’re the intended recipient. Excludes the workspace and brain names.',
  });

export const WorkspaceInvitationDetailSchema = z
  .strictObject({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    workspaceId: WorkspaceIdSchema,
    workspaceName: InvitationWorkspaceNameSchema,
    invitedBy: UserSchema.meta({
      description: 'The person who most recently sent, resent or changed the invitation.',
    }),
    workspaceRole: InvitationWorkspaceRoleSchema,
    status: InvitationStatusSchema,
    createdAt: z.iso.datetime().meta({ description: 'When the invitation was created.' }),
    expiresAt: InvitationExpirySchema,
    brains: z
      .array(
        InvitationBrainSchema.extend({
          name: z.string().nullable().meta({
            description:
              'Brain name while the invitation can still be accepted. Null once it is accepted, declined, canceled or expired, or when the brain is no longer available.',
          }),
        }),
      )
      .meta({ description: INVITATION_BRAINS_DESCRIPTION }),
    member: z.boolean().meta({
      description: 'Whether you are an active member of the inviting workspace now.',
    }),
    acceptedByYou: z.boolean().meta({
      description:
        'Whether your account accepted this invitation. Joining another way also sets this to `true` without applying the invitation’s workspace role or brain selections.',
    }),
  })
  .meta({
    id: 'WorkspaceInvitationDetail',
    description: 'A workspace invitation addressed to you.',
  });

const InvitationWorkspaceAliasSchema = z.string().meta({
  description:
    'Current alias of the inviting workspace, the first segment of its address (`/<workspaceAlias>/...`).',
});

const DocumentInvitationUrlSchema = z.url().meta({
  description:
    'Browser link to the shared document; use it as returned, and allow a moment for access to apply. Retries return the original link, which a later rename or move makes outdated; `me_sharedDocuments_list` lists the current `url`.',
  examples: ['https://example.com/acme/roadmap/~/Plans/Q4%20roadmap.md'],
});

const invitationAcceptedByYou = z.boolean().meta({
  description:
    'Whether your account accepted this invitation. Joining another way also sets this to `true` without applying the invitation’s workspace role or brain selections.',
});

export const WorkspaceInvitationForYouSchema = z
  .strictObject({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    workspaceId: WorkspaceIdSchema,
    workspaceAlias: InvitationWorkspaceAliasSchema,
    workspaceName: InvitationWorkspaceNameSchema,
    email: emailSchema('Invited email address, lowercased.'),
    role: InvitationWorkspaceRoleSchema,
    status: InvitationStatusSchema,
    invitedBy: InvitedBySchema,
    createdAt: z.iso.datetime().meta({ description: 'When the invitation was created.' }),
    expiresAt: InvitationExpirySchema,
    brains: z
      .array(
        InvitationBrainSchema.extend({
          name: z.string().nullable().meta({
            description:
              'Brain name while the invitation can still be accepted. `null` once it is accepted, declined, canceled or expired, or when the brain is no longer available.',
          }),
        }),
      )
      .meta({ id: 'InvitationForYouBrains', description: INVITATION_BRAINS_DESCRIPTION }),
    member: z.boolean().meta({
      description:
        'Whether you are an active member of the inviting workspace now. A pending administrator invitation stays pending after you join as a member, so accepting it still makes you an administrator.',
    }),
    acceptedByYou: invitationAcceptedByYou,
  })
  .meta({
    id: 'WorkspaceInvitationForYou',
    description: 'A workspace invitation addressed to your verified email, as you see it.',
  });

const DocumentInvitationForYouSchema = z
  .strictObject({
    kind: z.literal('document').meta({ description: invitationKindDescription }),
    id: InvitationIdSchema,
    workspaceId: WorkspaceIdSchema,
    workspaceAlias: InvitationWorkspaceAliasSchema,
    workspaceName: InvitationWorkspaceNameSchema,
    brainId: BrainIdSchema.meta({ description: 'ID of the brain holding the shared document.' }),
    brainAlias: z.string().nullable().meta({
      description:
        'Current brain alias while the invitation is pending. Returns `null` once it ends.',
    }),
    documentId: SharedFileIdSchema,
    email: emailSchema('Invited email address, lowercased.'),
    role: responseEnum(['viewer'], { description: 'Document role granted on acceptance.' }),
    status: InvitationStatusSchema,
    invitedBy: InvitedBySchema,
    createdAt: z.iso.datetime().meta({ description: 'When the invitation was created.' }),
    expiresAt: InvitationExpirySchema,
    documentTitle: z.string().nullable().meta({
      description:
        'Document name without its folder. Only available while the invitation is pending. Returns `null` once it ends or when the document or brain is unavailable.',
    }),
    path: DocumentPathSchema.nullable().meta({
      description:
        'Document path in the brain, including the folder and extension, such as `guides/setup.md`. Returns `null` once the invitation ends or when the document or brain is unavailable.',
    }),
    acceptedByYou: invitationAcceptedByYou.meta({
      description: 'Whether your account accepted this invitation.',
    }),
  })
  .meta({
    id: 'DocumentInvitationForYou',
    description: 'A document invitation addressed to your verified email, as you see it.',
  });

export const InvitationForYouSchema = responseUnion(
  z.discriminatedUnion('kind', [WorkspaceInvitationForYouSchema, DocumentInvitationForYouSchema]),
  {
    id: 'InvitationForYou',
    description:
      'An invitation addressed to your verified email, to a workspace or to one document. `kind` says which. Keep invitations of unfamiliar kinds without offering actions for them.',
  },
);

export const AcceptedInvitationForYouSchema = responseUnion(
  z.discriminatedUnion('kind', [
    WorkspaceInvitationForYouSchema,
    DocumentInvitationForYouSchema.extend({ url: DocumentInvitationUrlSchema }).meta({
      id: 'AcceptedDocumentInvitationForYou',
      description: 'The accepted document invitation, with the link to open the document.',
    }),
  ]),
  {
    id: 'AcceptedInvitationForYou',
    description:
      'The accepted invitation as you see it. A workspace invitation names the workspace you joined in `workspaceId`; a document invitation carries the link to open the document in `url`. Access can take a moment to apply.',
  },
);

const PendingWorkspaceInvitationSchema = WorkspaceInvitationForYouSchema.extend({
  workspaceRole: InvitationWorkspaceRoleSchema,
}).meta({
  id: 'ReceivedInvitation',
  description: 'A pending workspace invitation. `workspaceRole` carries the same value as `role`.',
});

const PendingDocumentInvitationSchema = DocumentInvitationForYouSchema.extend({
  brainAlias: z.string().meta({
    description: 'Current brain alias, the second segment in `/<workspaceAlias>/<brainAlias>/...`.',
  }),
  documentTitle: z.string().meta({
    description:
      'Current name of the shared document, without its folder. Documents in different folders can share it.',
  }),
  path: DocumentPathSchema.meta({
    description:
      'Current path of the shared document in its brain, including its folder and extension. For example, `guides/setup.md`.',
  }),
}).meta({
  id: 'ReceivedDocumentInvitation',
  description: 'A pending document invitation addressed to your verified email.',
});

export const InvitationForYouPageSchema = z
  .object({
    items: z
      .array(
        responseUnion(
          z.discriminatedUnion('kind', [
            PendingWorkspaceInvitationSchema,
            PendingDocumentInvitationSchema,
          ]),
        ),
      )
      .meta({ description: 'Pending invitations on this page, newest first.' }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({
    id: 'InvitationForYouPage',
    description: 'Pending workspace and document invitations addressed to your verified email.',
  });

export const InvitationDetailSchema = responseUnion(
  z.discriminatedUnion('kind', [FileInvitationManagementSchema, WorkspaceInvitationDetailSchema]),
);

export const InvitationDeclineSchema = z
  .object({
    id: InvitationIdSchema,
    status: z.literal('declined').meta({ description: 'Always `declined`.' }),
  })
  .meta({ id: 'InvitationDecline', description: 'The declined invitation.' });

export const InvitationRevocationSchema = z
  .object({ id: InvitationIdSchema })
  .meta({ id: 'InvitationRevocation', description: 'The canceled invitation.' });

export const BrainTransferPreviewChangedSchema = z
  .object({
    ...problemTypeField,
    reason: z.literal('preview_changed').meta({
      description:
        'Brain access or the target workspace changed since `preview` was read, so nothing moved; send a fresh `preview` from `brains_transfers_preview`.',
    }),
  })
  .meta({
    id: 'BrainTransferPreviewChanged',
    description:
      'Why the brain was not transferred: the preview it was confirmed from is out of date.',
  });

export const BrainTransferSameWorkspaceSchema = z
  .object({
    ...problemTypeField,
    reason: z.literal('same_workspace').meta({
      description: 'The brain is already in the target workspace.',
    }),
  })
  .meta({
    id: 'BrainTransferSameWorkspace',
    description: 'Why the brain was not transferred: it is already in that workspace.',
  });

export const BrainTransferRefusalSchema = z
  .union([
    BrainTransferPreviewChangedSchema,
    BrainAliasTakenSchema,
    PlanLimitSchema,
    WorkspaceReadOnlySchema,
    BrainTransferSameWorkspaceSchema,
    REFUSAL_CAUSES.brain_access_blocked,
  ])
  .meta({
    id: 'BrainTransferRefusal',
    description:
      'Check `reason`. Refresh an outdated preview (`preview_changed`), choose an available alias (`alias_taken`) or a different workspace (`same_workspace`). Transfers also require available capacity (`plan_limit`), write access in both workspaces (`workspace_read_only`) and no unresolved access errors (`brain_access_blocked`).',
  });

export type BrainTransferRefusal = z.output<typeof BrainTransferRefusalSchema>;

export const BRAIN_TRANSFER_EFFECTS = [
  'keeps_role',
  'keeps_documents',
  'loses_access',
  'loses_workspace_access',
  'loses_documents',
] as const;

export type BrainTransferEffect = (typeof BRAIN_TRANSFER_EFFECTS)[number];

export const BrainTransferEffectSchema = responseEnum(BRAIN_TRANSFER_EFFECTS, {
  id: 'BrainTransferEffect',
  description:
    'How access changes: `keeps_role` (a destination member), `keeps_documents` (direct shares kept), `loses_access` (direct role lost; Guests are not members), `loses_workspace_access` (inherited access lost) or `loses_documents` (neither a destination member nor a Guest who accepted an invitation to this brain).',
});

export const BrainTransferPreviewSchema = z
  .object({
    brainId: BrainIdSchema,
    workspaceId: WorkspaceIdSchema.meta({ description: 'ID of the target workspace.' }),
    audience: responseEnum(BRAIN_AUDIENCES, {
      description: 'Audience after the transfer. Personal workspaces always use `restricted`.',
    }),
    preview: z.string().min(1).meta({
      description:
        'Pass this value as `preview` to `brains_transfer`. If anyone’s access would differ from the preview, the API returns `PREVIEW_CHANGED`.',
    }),
    affected: z.array(BrainTransferEffectSchema).max(BRAIN_TRANSFER_EFFECTS.length).meta({
      description:
        'Each applicable change appears once, in order of `keeps_role`, `keeps_documents`, `loses_access`, `loses_workspace_access` and `loses_documents`. Check `audience` for inherited access at the destination. Even an empty list excludes the loss of workspace-wide document shares.',
    }),
  })
  .meta({
    id: 'BrainTransferPreview',
    description:
      'Access changes, without names or counts: you stay an Owner, only destination members keep direct roles, members and Guests who accepted an invitation to this brain keep direct shares, and every workspace-wide document share closes, even with `affected` empty.',
  });

export const BrainLifecycleSchema = z
  .object({
    brainId: BrainIdSchema,
  })
  .meta({ id: 'BrainLifecycleChange', description: 'The deleted brain.' });

export const WorkspaceInvitationAcceptanceSchema = z
  .strictObject({
    kind: z.literal('workspace').meta({ description: invitationKindDescription }),
    workspaceId: WorkspaceIdSchema,
  })
  .meta({
    id: 'WorkspaceInvitationAcceptance',
    description:
      'The workspace you joined. Access can take a moment to apply. Retrying returns the original result without granting access again.',
  });

export const InvitationAcceptanceSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('document').meta({ description: invitationKindDescription }),
        brainId: BrainIdSchema,
        documentId: SharedFileIdSchema,
        url: DocumentInvitationUrlSchema,
      })
      .meta({
        id: 'DocumentInvitationAcceptance',
        description:
          'The shared document and the link to open it. Accepting the invitation again returns the same document without changing access.',
      }),
    WorkspaceInvitationAcceptanceSchema,
  ]),
);

const JoinableWorkspaceSchema = z
  .object({
    id: WorkspaceFieldsSchema.shape.id,
    name: WorkspaceFieldsSchema.shape.name,
    alias: WorkspaceFieldsSchema.shape.alias,
    domain: emailDomainSchema(
      'The email domain, such as `acme.com`, that the workspace approved and that your Google Workspace sign-in proves, the `companyDomain` of `me_get`.',
    ),
  })
  .meta({
    id: 'JoinableWorkspace',
    description:
      'A workspace you can join without an invitation, because it approved the domain your Google Workspace sign-in proves.',
  });

export const JoinableWorkspacePageSchema = z.object({
  items: z
    .array(JoinableWorkspaceSchema)
    .meta({ description: 'Workspaces you can join on this page.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const WorkspaceJoinedSchema = z
  .object({
    workspace: WorkspaceSchema,
    membershipState: MembershipStateSchema,
  })
  .meta({
    id: 'WorkspaceJoined',
    description:
      'The workspace you joined, as `workspaces_get` returns it to you, and the status of your membership. Until membership takes effect, `workspaces_list` may omit the workspace.',
  });

export const WorkspaceCompanyDomainSchema = z
  .object({
    domain: EmailDomainSchema,
    approvedBy: UserSchema.meta({ description: 'The person who approved the domain.' }),
    approvedAt: z.iso.datetime().meta({ description: 'When the domain was approved.' }),
  })
  .meta({
    id: 'WorkspaceCompanyDomain',
    description:
      'Approved email domain. A verified Google Workspace sign-in with this domain lets people join a Team workspace without an invitation.',
  });

export const WorkspaceCompanyDomainPageSchema = z.object({
  items: z
    .array(WorkspaceCompanyDomainSchema)
    .meta({ description: 'Approved domains on this page, ordered by domain.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

const COMPANY_DOMAIN_REFUSAL_REASONS = [
  'not_your_email_domain',
  'email_unverified',
  'domain_not_proven',
  'school_domain',
] as const;

export const CompanyDomainRefusalSchema = z
  .strictObject({
    ...problemTypeField,
    reason: z.enum(COMPANY_DOMAIN_REFUSAL_REASONS).meta({
      description:
        'Why the domain is ineligible: `not_your_email_domain`; `email_unverified` (verify your email); `domain_not_proven` (sign in with Google Workspace so `me_get` shows `companyDomain`); `school_domain` (matches a school pattern such as `.edu`, `.ac.uk` or `.k12.ca.us`).',
    }),
  })
  .meta({
    id: 'CompanyDomainRefusal',
    description: 'Why the workspace could not approve the email domain.',
  });

export type CompanyDomainRefusal = z.infer<typeof CompanyDomainRefusalSchema>;

const PERSONAL_WORKSPACE_RULE_MEANING = 'use a Team workspace.';

const WORKSPACE_RULE_REASONS_LIST = 'the action’s `capabilities` restrictions, `reason` first.';

export const WorkspaceActionRefusalSchema = refusalDataSchema({
  id: 'WorkspaceActionRefusal',
  description: 'This action requires a Team workspace.',
  reasons: { personal_workspace: PERSONAL_WORKSPACE_RULE_MEANING },
  reasonsList: WORKSPACE_RULE_REASONS_LIST,
});

export const InvitationRuleRefusalSchema = refusalDataSchema({
  id: 'InvitationRuleRefusal',
  description: 'Why you couldn’t create an invitation.',
  reasons: {
    personal_workspace: PERSONAL_WORKSPACE_RULE_MEANING,
    company_domain_required:
      'Members invite only from an approved company domain; ask an Owner or Admin.',
  },
  reasonsList: WORKSPACE_RULE_REASONS_LIST,
});

const WorkspaceRuleRefusalSchema = z.object({
  reason: z.string(),
  retryable: z.boolean(),
  reasons: z.array(z.string().min(1)).min(1),
});

const WORKSPACE_RULE_REASONS: ReadonlySet<string> = new Set(
  InvitationRuleRefusalSchema.options.map(({ shape }) => shape.reason.value),
);

export function isWorkspaceRuleRefusal(data: unknown): boolean {
  if (InvitationRuleRefusalSchema.safeParse(data).success) return true;
  const later = WorkspaceRuleRefusalSchema.safeParse(data);
  return later.success && !WORKSPACE_RULE_REASONS.has(later.data.reason);
}

const BRAIN_STATUS_DESCRIPTION =
  '`ready`: usable, though a connection URL can be `null`. `pending`: setting up, creator only. `reopening`: your Personal workspace is reactivating. `suspended`: blocked, data kept.';

const BrainStatusSchema = responseEnum(['pending', 'ready', 'suspended', 'reopening'], {
  description: `${BRAIN_STATUS_DESCRIPTION} Treat unknown statuses as unavailable.`,
});

export const CREATION_DEADLINE_EXCEEDED = 'creation_deadline_exceeded';

const BrainDetailStatusSchema = responseEnum(
  ['pending', 'ready', 'suspended', 'reopening', 'failed'],
  {
    description: `${BRAIN_STATUS_DESCRIPTION} \`failed\`: setup stopped; recreate with a new key. Treat unknown statuses as unavailable.`,
  },
);

export const BrainFieldsSchema = z.object({
  audience: responseEnum(BRAIN_AUDIENCES, {
    description: BrainAudienceSchema.description,
  }),
  id: BrainIdSchema,
  workspaceId: WorkspaceIdSchema,
  name: z.string().meta({ description: 'Brain display name.' }),
  alias: z.string().meta({
    description: 'Brain alias used in URLs.',
    examples: ['handbook'],
  }),
  description: z.string().meta({
    description: 'One-line description of the brain’s contents. Empty if unset.',
    examples: ['Runbooks and on-call notes for the payments service'],
  }),
  status: BrainStatusSchema,
  origin: z
    .url()
    .nullable()
    .meta({
      description:
        'API and tool endpoint, or `null` unless the brain is `ready`. Use `url` to share a browser link.',
      examples: ['https://example.com/brains/brn_01m7p56r9wf3jtg6dpvx1etd74'],
    }),
  url: z
    .url()
    .nullable()
    .meta({
      description:
        'Link to open the brain in a browser. Returns `null` until the brain is `ready` and both the workspace and brain aliases are available.',
      examples: ['https://example.com/acme/handbook'],
    }),
  collabUrl: z
    .url()
    .nullable()
    .meta({
      description: 'WebSocket URL for collaboration, or `null` if unavailable.',
      examples: ['wss://example.com/brains/brn_01m7p56r9wf3jtg6dpvx1etd74/collab'],
    }),
});

const CloudBrainOwnIdSchema = ResourceIdSchemas.brain.meta({
  description: `Brain ID. ${idFormsDescription('brain')}`,
});

const LocalBrainOwnIdSchema = BrainIdSchema.meta({
  description: 'ID assigned on this computer. Local and cloud IDs are separate.',
});

const CloudKindSchema = z.literal('cloud').default('cloud').meta({
  description: '`cloud` identifies a brain stored in a cloud workspace.',
});

export const LocalBrainSchema = z
  .object({
    kind: z.literal('local').meta({
      description: '`local` identifies a brain stored on this computer.',
    }),
    id: LocalBrainOwnIdSchema,
    name: z.string().meta({ description: 'Brain display name.' }),
    alias: z.string().nullable().meta({
      description:
        'Local alias used after `this-device/` in agent and CLI commands. Returns `null` if this computer has no alias on record.',
    }),
    description: z.string().meta({
      description: 'One-line summary of the brain’s contents. Empty if unset.',
      examples: ['Runbooks and on-call notes for the payments service'],
    }),
    folder: z.string().meta({
      description: 'Local folder containing the brain’s files, with symbolic links resolved.',
    }),
  })
  .meta({ id: 'LocalBrain', description: 'A brain kept on this computer.' });

export const BrainAliasPreviewSchema = z
  .strictObject({
    alias: z.string().meta({
      description:
        'Available alias based on the name in lowercase kebab-case. Names without letters or digits use `brain`. Conflicts add a numeric suffix such as `-2` or a random suffix.',
    }),
  })
  .meta({ id: 'BrainAliasPreview', description: 'A free alias for a new brain.' });

const LAST_OPENED_AT_DESCRIPTION = 'When you last opened the brain.';

const BrainCreatedAtSchema = timestampSchema('When the brain was created.');

const BrainUpdatedAtSchema = timestampSchema(
  'Last change to the brain’s name, alias, description, audience, members or their roles, including a move that changes any of them. Content edits, file sharing and `status` changes leave it as it was.',
);

export const OpenedBrainSchema = z
  .object({
    brainId: BrainIdSchema,
    lastOpenedAt: timestampSchema(LAST_OPENED_AT_DESCRIPTION),
  })
  .meta({ id: 'OpenedBrain', description: 'When you last opened a brain.' });

export const CloudBrainSchema = BrainFieldsSchema.extend({
  id: CloudBrainOwnIdSchema,
  status: BrainDetailStatusSchema,
  kind: CloudKindSchema,
  createdAt: BrainCreatedAtSchema,
  updatedAt: BrainUpdatedAtSchema,
  capabilities: BrainCapabilitiesSchema.meta({
    description:
      'Actions available with your current permissions and workspace status. Pending setup blocks all actions with `brain_setting_up`, and reopening blocks them with `brain_reopening`. Access changes can take time to appear. Each request checks permissions again.',
  }),
  lastOpenedAt: timestampSchema(LAST_OPENED_AT_DESCRIPTION)
    .nullable()
    .meta({
      description: `${LAST_OPENED_AT_DESCRIPTION} Null when no open is recorded. Activity may arrive after the response.`,
    }),
  owners: BrainOwnersSchema,
  usage: BrainUsageSchema.optional().meta({
    description:
      'Latest `documentStorage` and `assetStorage` counts, only from `brains_get` and `brains_list` with `includeUsage=true`. A `0` can mean empty storage or no measurement yet. Limits are `null`; check `brains_space_get` for remaining capacity. Failed creations omit usage.',
  }),
}).meta({
  id: 'CloudBrain',
  description:
    'A brain stored in a cloud workspace: details, available actions, restrictions, Owners and last open time.',
});

function localBrainFilledIn(answer: unknown): unknown {
  if (!isPublicApiAnswerObject(answer) || Reflect.get(answer, 'kind') !== 'local') return answer;
  return { alias: null, description: '', ...answer };
}

function cloudBrainFilledIn(answer: unknown): unknown {
  if (!isPublicApiAnswerObject(answer)) return answer;
  if (Reflect.get(answer, 'kind') === 'local') return localBrainFilledIn(answer);
  return { lastOpenedAt: null, owners: [], ...answer };
}

function readingBrainFrom<T extends z.ZodType>(schema: T) {
  return readingOwnIdFrom(
    'brainId',
    z.preprocess<unknown, T, z.input<T>>(cloudBrainFilledIn, schema),
  );
}

export const CloudBrainAnswerSchema = readingBrainFrom(CloudBrainSchema);

export const BrainSchema = readingBrainFrom(
  closedResponseUnion(z.discriminatedUnion('kind', [CloudBrainSchema, LocalBrainSchema]), {
    id: 'Brain',
    description:
      'Check `kind` for a cloud brain with available actions or a local brain with a folder path.',
  }),
);

export const BrainPageSchema = z.object({
  items: z.array(readingOwnIdFrom('brainId', CloudBrainSchema)).meta({
    description:
      'Lists accessible brains in the order `sortBy` and `sortOrder` choose, including your pending creations and reopening Personal workspace entries. Includes Owners and optional usage. Keep paging until `nextCursor` is `null`, even if a page contains fewer than `limit` items.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

const NotificationIdSchema = z
  .string()
  .min(1)
  .max(200)
  .meta({ description: 'Notification identifier.' });

export const NotificationIdParamSchema = NotificationIdSchema.meta({
  description: 'Notification ID from `me_notifications_list`.',
});

export const NotificationCursorSchema = z
  .string()
  .min(1)
  .max(1024)
  .meta({ description: 'Opaque cursor returned by an earlier call.' });

const NotificationBrainIdSchema = BrainIdSchema.nullable().meta({
  description: 'Associated brain, or `null` for a workspace notification.',
});

const NotificationTitleSchema = z.string().nullable().meta({
  description:
    'Original title, such as a document name or the email of an invitee or new member. Renaming a document leaves this unchanged. Returns `null` if unknown.',
});

const NotificationThreadIdSchema = NotificationSubjectIdSchema.meta({
  description:
    'Thread ID from a comment’s `id` or a notification’s `subject.threadId`. Use the exact value, including for imported threads.',
});

const notificationSubjectKind = <const Kind extends string>(kind: Kind, description: string) =>
  z.literal(kind).meta({ description: `\`${kind}\`: ${description}` });

const NotificationSubjectSchema = responseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: notificationSubjectKind('comment_thread', 'a comment thread.'),
        threadId: NotificationThreadIdSchema,
      })
      .meta({
        id: 'CommentThreadNotificationSubject',
        description: 'The comment thread the notification is about, in the brain in `brainId`.',
      }),
    z
      .object({
        kind: notificationSubjectKind('document', 'a document.'),
        documentId: ResourceIdSchemas.document.meta({
          description: `Document ID from \`me_sharedDocuments_list\`. ${idFormsDescription('document')}`,
        }),
      })
      .meta({
        id: 'DocumentNotificationSubject',
        description: 'The document the notification is about, in the brain in `brainId`.',
      }),
    z
      .object({
        kind: notificationSubjectKind('brain', 'a brain.'),
        brainId: ResourceIdSchemas.brain.meta({ description: 'The brain.' }),
      })
      .meta({
        id: 'BrainNotificationSubject',
        description: 'The brain the notification is about.',
      }),
    z
      .object({
        kind: notificationSubjectKind('workspace', 'a workspace.'),
        workspaceId: ResourceIdSchemas.workspace.meta({ description: 'The workspace.' }),
      })
      .meta({
        id: 'WorkspaceNotificationSubject',
        description: 'The workspace the notification is about.',
      }),
    z
      .object({
        kind: notificationSubjectKind('invitation', 'an invitation to the workspace.'),
        invitationId: ResourceIdSchemas.invitation.meta({
          description: `The invitation. ${idFormsDescription('invitation')}`,
        }),
      })
      .meta({
        id: 'InvitationNotificationSubject',
        description: 'The invitation the notification is about.',
      }),
    z
      .object({
        kind: notificationSubjectKind('member', 'a workspace member.'),
        userId: ResourceIdSchemas.user.meta({ description: 'The member.' }),
      })
      .meta({
        id: 'MemberNotificationSubject',
        description: 'The workspace member the notification is about.',
      }),
  ]),
  {
    id: 'NotificationSubject',
    description:
      'Type and ID of the resource that triggered the notification. Future replies may include new kinds.',
  },
);

const NotificationEventNameSchema = responseEnum(INBOX_NOTIFICATION_EVENT_NAMES, {
  description:
    'What happened: `comment_mention` or `comment_reply` in the `subject` thread; `membership_added` (you were added); `invitation_sent` (to the email in `title`); `invitation_accepted` (by `createdBy`); `membership_joined` (through company access); `document_shared` (with you).',
});

export const NotificationSchema = z
  .object({
    id: NotificationIdSchema.meta({
      description:
        'Use this ID with `me_notifications_get` or in `notificationIds` for `me_notifications_markRead`.',
    }),
    eventName: NotificationEventNameSchema,
    workspaceId: WorkspaceIdSchema,
    brainId: NotificationBrainIdSchema,
    title: NotificationTitleSchema,
    createdBy: UserSchema.nullable().meta({
      description:
        'Person who triggered the notification directly or through an agent. Returns `null` if unknown.',
    }),
    actor: ActorSchema.nullable().meta({
      description:
        'Software that triggered the event, such as `Claude` or `Agent` for an unnamed agent. Returns `null` if the person acted directly.',
    }),
    createdAt: timestampSchema(
      'Creation time. If someone removes a mention and later adds it back, the recreated notification has a new ID and a new timestamp.',
    ),
    updatedAt: timestampSchema(
      'Equals `createdAt` until a reply is edited into a mention, which marks it unread. Removing the mention deletes it unless you wrote or were mentioned earlier in the thread; then it reverts to a reply.',
    ),
    readAt: z.iso.datetime().nullable().meta({
      description: 'When you read the notification, or `null` if unread.',
    }),
    subject: NotificationSubjectSchema,
  })
  .meta({
    id: 'Notification',
    description:
      'One of your notifications. `eventName` says what happened and `subject` what it is about.',
  });

export type NotificationItem = z.output<typeof NotificationSchema>;

export const NotificationListLimitSchema = pageLimitSchema({
  minimum: 0,
  maximum: PAGE_LIMIT_MAX,
  defaultLimit: PAGE_LIMIT_DEFAULT,
  description:
    'Maximum notifications to return. Set to `0` with `includeTotalCount=true` to return only the count.',
});

export const NotificationListSchema = z.object({
  items: z.array(NotificationSchema).meta({
    description: 'Notifications on this page, newest first by `updatedAt`, then by `id`.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const MAX_MARK_READ_NOTIFICATION_IDS = 100;

const notificationMarkReadSchema = z
  .discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('notifications').meta({
          description: 'Mark specific notifications as read by ID.',
        }),
        notificationIds: z
          .array(NotificationIdSchema)
          .min(1)
          .max(MAX_MARK_READ_NOTIFICATION_IDS)
          .meta({
            description:
              'IDs from your notifications list. Only these notifications are marked read.',
          }),
      })
      .meta({
        id: 'MarkNotificationsRead',
        description: 'Marks specific notifications as read by ID.',
      }),
    z
      .strictObject({
        kind: z.literal('thread').meta({
          description: 'Mark notifications for a single comment thread as read.',
        }),
        threadId: NotificationThreadIdSchema,
        brainId: DescribedBrainIdSchema.meta({
          description:
            'Brain ID only. Identifies the thread’s brain because imported thread IDs can repeat across brains.',
        }),
      })
      .meta({
        id: 'MarkThreadNotificationsRead',
        description: 'Marks notifications for one comment thread as read.',
      }),
    z
      .strictObject({
        kind: z.literal('workspace').meta({
          description: 'Mark notifications for an entire workspace as read.',
        }),
        workspaceId: WorkspaceIdOnlySchema,
      })
      .meta({
        id: 'MarkWorkspaceNotificationsRead',
        description: 'Marks notifications for one workspace as read.',
      }),
  ])
  .meta({
    description: 'Select notifications by ID, comment thread or workspace.',
  });

type SelectorKeys<Selector> = Selector extends unknown ? keyof Selector : never;
type ExclusiveSelectorInput<Selector, AllSelectors = Selector> = Selector extends unknown
  ? Selector & { [Key in Exclude<SelectorKeys<AllSelectors>, keyof Selector>]?: never }
  : never;

export const NotificationMarkReadSchema: z.ZodType<
  z.output<typeof notificationMarkReadSchema>,
  ExclusiveSelectorInput<z.input<typeof notificationMarkReadSchema>>
> = notificationMarkReadSchema;

export const NotificationsMarkedReadSchema = z
  .object({
    marked: z.number().int().nonnegative().meta({
      description: 'Number of notifications newly marked as read.',
    }),
  })
  .meta({ id: 'NotificationsMarkedRead', description: 'How many notifications were marked read.' });

export const BRAIN_MEMBER_ACCESS_SOURCES = ['brain', 'workspace'] as const;

export type BrainMemberAccessSource = (typeof BRAIN_MEMBER_ACCESS_SOURCES)[number];

const brainMemberAccessSourceMeanings =
  '`brain` means a direct role. `workspace` means Editor access inherited through active workspace membership in a Team brain.';

export const BrainMemberAccessSourceSchema = z.enum(BRAIN_MEMBER_ACCESS_SOURCES).meta({
  description: `${brainMemberAccessSourceMeanings}`,
});

export const BrainRoleVersionSchema = z.string().min(1).max(200).meta({
  description:
    'Use the `roleVersion` from the direct member row. A changed or re-granted role returns `412`. Review the new role before trying again.',
});

export const BrainMemberSchema = z
  .object({
    userId: UserIdSchema.meta({ description: 'Identifier of the person.' }),
    name: z.string().meta({ description: 'Display name of the person.' }),
    email: emailSchema('Email address of the person.'),
    image: profileImageSchema("the person's"),
    role: responseEnum(BRAIN_ROLES, {
      description:
        'Direct role or inherited Editor access, all requiring active workspace membership. Viewers read content, with thread anchors but no comments; Editors also comment, edit and share; Owners also manage Owners and delete the brain.',
    }),
    roleVersion: BrainRoleVersionSchema.nullable().meta({
      description:
        'Identifies this assignment of the direct role. Send it to change or remove the role. A workspace row always returns `null`, even if the person also has a direct role.',
    }),
    inheritedFrom: responseEnum(BRAIN_MEMBER_ACCESS_SOURCES, {
      description: `${brainMemberAccessSourceMeanings} When both apply, only the direct role appears by default. Use \`inheritedFrom=workspace\` to see inherited access.`,
    }),
    createdAt: z.iso.datetime().nullable().meta({
      description:
        'When the member first received their current direct access. Role changes preserve the timestamp. Removing and granting access again resets it. Returns `null` for inherited access or an unknown date.',
    }),
    updatedAt: z.iso.datetime().nullable().meta({
      description:
        'When the direct role was last assigned or changed. Initially matches `createdAt`. Returns `null` for inherited access or an unknown date.',
    }),
    capabilities: BrainMemberCapabilitiesSchema.meta({
      description:
        'What you can do to this direct role, even in a read-only workspace; inherited rows give `no_named_role` for both actions. `brains_leave` removes your own role without sharing permission.',
    }),
  })
  .refine(
    (member) =>
      (member.inheritedFrom !== 'brain' || member.roleVersion !== null) &&
      (member.inheritedFrom !== 'workspace' || member.roleVersion === null),
    { path: ['roleVersion'], message: 'Only a direct role has a role version.' },
  )
  .meta({
    id: 'BrainMember',
    description: 'Member, access source, role and available actions.',
  });

export const BrainMembersAddedSchema = z
  .object({
    members: z.array(BrainMemberSchema).meta({
      description:
        'Each person in the request with their direct role, in request order, as `brains_members_get` returns them.',
    }),
  })
  .meta({ id: 'BrainMembersAdded', description: 'The direct roles the request assigned.' });

export const BrainMemberPageSchema = z.object({
  items: z.array(BrainMemberSchema).meta({
    description: 'People with access on this page. Saved roles may take a moment to take effect.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

export const CurrentRevisionSchema = z
  .object({
    currentRevision: z.string().meta({ description: 'The revision to re-read and retry against.' }),
  })
  .meta({
    id: 'CurrentRevision',
    description: 'Current revision. Reread the resource and retry with the latest revision.',
  });

export const NotFoundResourceSchema = z
  .object({
    resource: z.enum(['document', 'brain']).meta({
      description:
        'Identifies the missing document or brain. Inaccessible brains also return `brain`. If you have access only through a shared document, missing and unshared documents both return `brain`.',
    }),
  })
  .meta({ id: 'DocumentResource', description: 'Which resource was not found.' });

export type NotFoundResource = z.infer<typeof NotFoundResourceSchema>['resource'];

export const SCOPE_NOT_FOUND_RESOURCES = ['workspace', 'invitation', 'member'] as const;

export const ScopeNotFoundSchema = z
  .object({
    resource: z.enum(SCOPE_NOT_FOUND_RESOURCES).meta({
      description:
        'Missing or inaccessible workspaces and invitations return `workspace` and `invitation` respectively. A workspace member looking up an unknown user ID receives `member`.',
    }),
  })
  .meta({ id: 'ScopeResource', description: 'Which resource was not found.' });

export type ScopeNotFound = z.infer<typeof ScopeNotFoundSchema>;

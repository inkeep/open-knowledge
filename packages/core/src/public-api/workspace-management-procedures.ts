import * as z from 'zod';
import {
  INVITATION_LIFETIME_DAYS,
  INVITATION_RESENDS_PER_EMAIL_PER_HOUR,
  INVITATION_RESENDS_PER_INVITER_PER_HOUR,
  INVITATIONS_PER_EMAIL_PER_DAY,
  INVITATIONS_PER_INVITER_PER_DAY,
  INVITATIONS_PER_WORKSPACE_PER_DAY,
  PLAN_PRICE_PERIODS,
  PUBLIC_TRIAL_STATUSES,
  WORKSPACE_DELETION_BRAIN_LIMIT,
} from '../public-api-values.ts';
import { BrainAudienceSchema } from './brain-permissions.ts';
import {
  BrainPathIdSchema,
  COMPANY_DOMAIN_MANAGERS,
  RETIRED_OPERATION_ID,
  WorkspaceRefSchema,
} from './contract-shared.ts';
import { procedure } from './define.ts';
import { BRAIN_ACCESS_CAUSES } from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { errorWithProblemTypeOnly } from './errors/type-field.ts';
import { InputValidationIssuesSchema } from './families/shared.ts';
import {
  brainRelationAction,
  brainTransfer,
  fileInvitationMutation,
  invitationKinds,
  workspaceAction,
  workspaceMemberAction,
  workspaceRequirementByInput,
} from './permission.ts';
import {
  AliasSchema,
  BillingSessionSchema,
  BrainAliasPreviewSchema,
  BrainLifecycleSchema,
  BrainTransferPreviewSchema,
  CloudBrainAnswerSchema,
  DESCRIPTION_TEXT_RULE,
  DescriptionSchema,
  detailedInputHeaders,
  EmailDomainSchema,
  InvitationCreationSchema,
  InvitationIdSchema,
  InvitationRevocationSchema,
  NameSchema,
  ScopeNotFoundSchema,
  UnifiedInvitationCreationInputSchema,
  UserIdSchema,
  WorkspaceCompanyDomainSchema,
  WorkspaceDeletionReceiptSchema,
  WorkspaceDepartureSchema,
  WorkspaceIdSchema,
  WorkspaceInvitationCreationInputSchema,
  WorkspaceMemberRemovedSchema,
  WorkspaceMemberSchema,
  WorkspaceRoleSchema,
  WorkspaceSchema,
  WorkspaceSubscriptionCancelledSchema,
  WorkspaceTrialSchema,
} from './schemas.ts';
import {
  createBrains,
  deleteWorkspace as deleteWorkspaceAction,
  inviteMembers,
  manageBilling,
  manageCompanyDomains,
  manageMembers,
  updateWorkspace as updateWorkspaceAction,
} from './workspace/actions.ts';

const InputValidationIssuesOrSubscriptionCancelledSchema = z
  .union([InputValidationIssuesSchema, WorkspaceSubscriptionCancelledSchema])
  .meta({
    id: 'InputValidationIssuesOrSubscriptionCancelled',
    description:
      '`issues` lists validation errors. No changes were made in that case. `subscriptionCancelled` means the workspace name changed after subscription cancellation.',
  });

const INVITATION_SEND_LIMITS = `Workspace and document invitations have separate limits. For each type, a workspace can send ${INVITATIONS_PER_WORKSPACE_PER_DAY} invitations per 24 hours, including up to ${INVITATIONS_PER_EMAIL_PER_DAY} per email address. You can send ${INVITATIONS_PER_INVITER_PER_DAY} across all workspaces in that time. Canceled invitations still count. Exceeding a limit returns \`INVITATION_LIMIT\` with the limit name and \`retryAt\`.`;

const COMPANY_DOMAIN_ACTION =
  'Only Owners and Admins can manage domains. Personal workspaces return `personal_workspace`.';

export const getWorkspaceCompanyDomain = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/company-domains/{domain}',
    operationId: 'workspaces_companyDomains_get',
    summary: 'Get an approved email domain',
    description:
      'Returns an approved company domain, who approved it and when. Unapproved domains return `404`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_update' },
      },
      text: COMPANY_DOMAIN_MANAGERS,
    },
    stability: 'alpha',
    effect: 'read',
  },
)
  .errors({
    FORBIDDEN: {},
    SERVICE_UNAVAILABLE: {},
  })
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema, domain: EmailDomainSchema }))
  .output(WorkspaceCompanyDomainSchema);

export const approveWorkspaceCompanyDomain = procedure(
  {
    method: 'PUT',
    path: '/v1/workspaces/{workspaceId}/company-domains/{domain}',
    operationId: 'workspaces_companyDomains_approve',
    summary: 'Approve your company email domain',
    description:
      'Allows people who sign in through Google Workspace with this domain to join using `workspaces_join`. You can only approve the domain of your verified Google Workspace email, such as `acme.com` for `person@acme.com`. Check `companyDomain` in `me_get`.\n\nRemoved members cannot rejoin this way. A new approval returns `201`. Approving the same domain again returns `200` with the existing approval and changes nothing.',
    successResponses: {
      200: { description: 'The existing domain approval.' },
      201: { description: 'The new domain approval.' },
    },
  },
  {
    credentials: 'api-client',
    permission: workspaceAction(
      manageCompanyDomains,
      `${COMPANY_DOMAIN_ACTION} For \`COMPANY_DOMAIN_REFUSED\`, check \`data.domainRefusal\`. The domain must match your email (\`not_your_email_domain\`), your email must be verified (\`email_unverified\`) and Google Workspace must confirm the domain (\`domain_not_proven\`). School domains are ineligible (\`school_domain\`).`,
    ),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({
    FORBIDDEN: {},
    ...causes('COMPANY_DOMAIN_REFUSED', 'PERSONAL_WORKSPACE'),
  })
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema, domain: EmailDomainSchema }))
  .output(WorkspaceCompanyDomainSchema);

export const removeWorkspaceCompanyDomain = procedure(
  {
    method: 'DELETE',
    path: '/v1/workspaces/{workspaceId}/company-domains/{domain}',
    operationId: 'workspaces_companyDomains_remove',
    summary: 'Remove an approved email domain',
    description:
      'Stops new members from joining through this domain and returns the removed approval. Existing members keep their roles and access.\n\nRemoving a domain cancels pending invitations from Members at that domain. Removing the last approved domain cancels all pending invitations from Members. Invitations from Owners and Admins remain valid. An unapproved domain returns `404`.',
  },
  {
    credentials: 'api-client',
    permission: workspaceAction(
      manageCompanyDomains,
      `${COMPANY_DOMAIN_ACTION} You can remove a domain another Owner or Admin approved.`,
    ),
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({
    FORBIDDEN: {},
    ...causes('PERSONAL_WORKSPACE'),
  })
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema, domain: EmailDomainSchema }))
  .output(WorkspaceCompanyDomainSchema);

export const createBrain = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/brains',
    operationId: 'brains_create',
    summary: 'Create a brain in a workspace',
    description: `Creates a brain and returns \`201\` with it as \`brains_get\` would, \`owners\` empty while setup is \`pending\`; check the workspace’s \`createBrains\` capability first. Poll \`brains_get\` every 1 to 2 seconds until \`status\` is \`ready\` or \`failed\`; setup unfinished after 10 minutes fails and frees the alias.\n\nAfter a lost response, retry with the same \`idempotencyKey\` and body. On \`409\` (\`IDEMPOTENCY_KEY_REUSED\`), check for the brain before using a new key; after a \`failed\` status, restart with a new key.`,
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: workspaceAction(
      createBrains,
      `Owners, Admins and Members have \`can_create_brains\`. For \`409\`, check \`code\`.\n\n- \`IDEMPOTENCY_KEY_REUSED\` can mean the request changed, the brain moved, its audience changed, someone deleted it after setup or you lost access.\n- \`ALIAS_TAKEN\` means you need another alias. Use \`workspaces_brainAliases_preview\` for a suggestion.\n- \`PLAN_LIMIT\` with \`limit\` \`brainCount\` means you must reduce the number of brains in the workspace or ask an Owner to upgrade the plan. It takes priority over \`ALIAS_TAKEN\`.\n- \`WORKSPACE_READ_ONLY\` requires a workspace Owner to subscribe in Billing.\n\nFor \`503\` \`BILLING_UNAVAILABLE\`, follow \`Retry-After\`.`,
      {
        replayAdmittedBecause:
          'the same account can retry with the original key and body even at the plan limit. Losing workspace membership can return `404`, and a pending membership change can return `503`.',
      },
    ),
    stability: 'beta',
    effect: 'create',
    idempotent: true,
    mcp: {
      summary:
        'Create a brain after checking the workspace’s createBrains capability. Call get with the new ID as brain until status is ready or failed. For plan-limit, wait until the workspace is below the limit or an Owner upgrades. For workspace-read-only, wait until an Owner subscribes. For billing-unavailable, retry later.',
      omit: ['contentSource'],
    },
  },
)
  .errors({
    ...causes(
      'ALIAS_TAKEN',
      'PLAN_LIMIT',
      'IDEMPOTENCY_KEY_REUSED',
      'WORKSPACE_READ_ONLY',
      'BILLING_UNAVAILABLE',
    ),
  })
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      audience: BrainAudienceSchema.meta({
        description:
          'Personal workspaces require Restricted access. Team workspaces default to Team access.',
      }).optional(),
      name: NameSchema.meta({ description: 'Display name.' }),
      alias: AliasSchema,
      description: DescriptionSchema.optional().meta({
        description: `Helps people and agents choose the brain. ${DESCRIPTION_TEXT_RULE} Omit or send an empty string for none.`,
      }),
      idempotencyKey: z
        .string()
        .min(1)
        .max(200)
        .meta({ description: 'Unique key for this request. Reuse it on retries.' }),
      contentSource: z.literal('local_import').optional().meta({
        description:
          'Set `local_import` to import an existing local brain. Only import requests are available until you seal the import. Use the same value on retries.',
      }),
    }),
  )
  .output(CloudBrainAnswerSchema);

export const previewBrainAlias = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/brain-aliases/preview',
    operationId: 'workspaces_brainAliases_preview',
    summary: 'Preview a new brain’s alias',
    description:
      'Suggests an alias for `brains_create` based on `name`. If another brain already uses the alias, even one you cannot see, the suggestion includes a suffix. A preview does not reserve the alias. Request another preview if creation returns `409` `ALIAS_TAKEN`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_create_brains' },
      },
      text: 'Requires `can_create_brains` on the workspace (Owners, Admins and Members).',
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      name: NameSchema.meta({ description: 'Display name of the brain to be created.' }),
    }),
  )
  .output(BrainAliasPreviewSchema);

export const updateWorkspace = procedure(
  {
    method: 'PATCH',
    path: '/v1/workspaces/{workspaceId}',
    operationId: 'workspaces_update',
    summary: 'Update a workspace',
    description:
      'Updates the display name, description or both. The alias stays the same. Returns the `workspaces_get` response without `usage`.',
  },
  {
    credentials: 'api-client',
    permission: workspaceAction(
      updateWorkspaceAction,
      'If concurrent updates change the same field, the last update wins.',
    ),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({ FORBIDDEN: {} })
  .input(
    z
      .strictObject({
        workspaceId: WorkspaceRefSchema,
        name: NameSchema.optional().meta({ description: 'New display name.' }),
        description: DescriptionSchema.optional().meta({
          description: `The workspace’s purpose, so people and agents can identify it. ${DESCRIPTION_TEXT_RULE} An empty string clears it.`,
        }),
      })
      .refine((value) => value.name !== undefined || value.description !== undefined, {
        error: 'Expected a name or description',
      }),
  )
  .output(WorkspaceSchema);

export const removeWorkspaceMember = procedure(
  {
    method: 'DELETE',
    path: '/v1/workspaces/{workspaceId}/members/{userId}',
    operationId: 'workspaces_members_remove',
    summary: 'Remove a workspace member',
    description:
      'Removes another member, revokes brain access and cancels pending invitations they sent or received. Their account and contributions remain. To remove yourself, use `workspaces_leave`.\n\nIf they are a brain’s only Owner, you become its Owner; this requires `can_remove_owners`. Returns the member as `workspaces_members_get` shows them, plus those brains in `takenOverBrains`. Someone who rejoined before the reply shows as `active`. Access can take a moment to end. Signed file links work until they expire, for up to 60 minutes.',
  },
  {
    credentials: 'api-client',
    permission: workspaceMemberAction(
      'remove',
      'Ask a workspace Owner for help with `SOLE_BRAIN_OWNER`. For `CONCURRENT_OPERATION`, wait for brain creation or another pending change to finish. For `BRAIN_ACCESS_BLOCKED`, resolve the earlier access error first. A `503` leaves access unchanged and is safe to retry. After a `500`, read the member with `workspaces_members_get`: the removal may have taken effect, and brains you took over list you in `owners` in `brains_list`.',
      {
        replayAdmittedBecause:
          'a repeat request succeeds without changing access. It returns the removed member again with an empty `takenOverBrains` list.',
      },
    ),
    stability: 'stable',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors(
    causes(
      'INSUFFICIENT_ROLE',
      'SELF',
      'MEMBER_REMOVED',
      'LAST_OWNER',
      'SOLE_BRAIN_OWNER',
      'BRAIN_ACCESS_BLOCKED',
      'CONCURRENT_OPERATION',
      'ADMINISTRATOR_REQUIRED',
    ),
  )
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      userId: UserIdSchema,
    }),
  )
  .output(WorkspaceMemberRemovedSchema);

export const leaveWorkspace = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/leave',
    operationId: 'workspaces_leave',
    summary: 'Leave a workspace',
    description:
      'Leaves the workspace and preserves your account and contributions. Members lose access to every brain in the workspace. The server cancels pending invitations they sent or received. Guests lose access to shared documents but keep their invitations. You cannot leave a Personal workspace.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'workspace-departure',
        asMember: { object: 'workspace', relation: 'can_discover' },
        asGuest: { object: 'workspace', relation: 'guest' },
      },
      text: 'Requires `can_discover` for members or `guest` for Guests. A second request after leaving returns `404`. You can safely retry a `503`.\n\n- `LAST_OWNER` means you are the last workspace Owner.\n- `LAST_BRAIN_OWNER` lists affected brains in `brains`. Assign another Owner or delete each one before leaving.\n- `CONCURRENT_OPERATION` means a brain you created is still in setup or another change is pending. Retry later.\n- `BRAIN_ACCESS_BLOCKED` requires resolving an earlier access error first.',
    },
    stability: 'stable',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(
    causes(
      'LAST_OWNER',
      'LAST_BRAIN_OWNER',
      'CONCURRENT_OPERATION',
      'BRAIN_ACCESS_BLOCKED',
      'ADMINISTRATOR_REQUIRED',
    ),
  )
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema }))
  .output(WorkspaceDepartureSchema);

export const updateWorkspaceMemberRole = procedure(
  {
    method: 'PATCH',
    path: '/v1/workspaces/{workspaceId}/members/{userId}',
    operationId: 'workspaces_members_update',
    summary: "Change a workspace member's role",
    description:
      'Sets an active member’s role to `owner`, `admin` or `member`. The last update wins. Brain access stays the same.\n\nTo transfer ownership, promote the other person to Owner before changing your own role. Demoting an Owner or Admin to Member cancels any pending invitations they sent that a Member could not send.\n\nReturns the member as `workspaces_members_get` shows them. While the change applies, `role` can show the earlier role and `capabilities` report `membership_pending`.',
  },
  {
    credentials: 'api-client',
    permission: workspaceMemberAction(
      'changeRole',
      'You may change your own role under the same rules. After a `500`, read the member with `workspaces_members_get`: the change may have been saved.',
    ),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors(
    causes(
      'INSUFFICIENT_ROLE',
      'SELF',
      'MEMBER_REMOVED',
      'LAST_OWNER',
      'CONCURRENT_OPERATION',
      'ADMINISTRATOR_REQUIRED',
    ),
  )
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      userId: UserIdSchema,
      role: WorkspaceRoleSchema.meta({ description: 'The new workspace role.' }),
    }),
  )
  .output(WorkspaceMemberSchema);

export const invitationRevocationPermission = invitationKinds(
  workspaceAction(manageMembers, 'Owners and Admins can cancel any workspace invitation.', {
    workspaceFrom: 'invitation.workspaceId',
    senderAdmittedBecause:
      'whoever sent an invitation, or last resent or changed it, can cancel it, which the workspace capability does not report because it depends on the invitation.',
  }),
  {
    requires: fileInvitationMutation,
    text: 'Requires `can_discover` on the workspace and `can_share` on the document. You do not need permission to manage workspace invitations. Inaccessible documents or brains return `404`. If you can view the document but cannot share it, or the workspace is read-only until an Owner subscribes, the API returns `INSUFFICIENT_ROLE` or `WORKSPACE_READ_ONLY`. Check `data.reasons`. An accepted document invitation returns `INVITATION_UNUSABLE`. Remove the access through document sharing instead.',
  },
  'Unknown invitations return `404`. Accepted or declined workspace invitations return `INVITATION_ANSWERED`.',
);

export const INVITATION_REVOCATION_ERRORS = {
  FORBIDDEN: {},
  ...BRAIN_ACCESS_CAUSES,
  ...causes(
    'PERSONAL_WORKSPACE',
    'INVITATION_ANSWERED',
    'INVITATION_UNUSABLE',
    'MEMBER_LIMIT',
    'CONCURRENT_OPERATION',
  ),
};

export const revokeInvitation = procedure(
  {
    method: 'DELETE',
    path: '/v1/invitations/{invitationId}',
    operationId: 'invitations_revoke',
    summary: 'Cancel a pending invitation',
    description:
      'Invalidates the invitation link. Repeating a cancellation succeeds. Canceling a workspace invitation in a Personal workspace returns `PERSONAL_WORKSPACE`.',
  },
  {
    credentials: 'api-client',
    permission: invitationRevocationPermission,
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
    mcp: {
      summary:
        'Cancel a pending invitation to disable its link. Repeating the request succeeds. You cannot cancel workspace invitations in a Personal workspace.',
    },
  },
)
  .errors(INVITATION_REVOCATION_ERRORS)
  .input(z.strictObject({ invitationId: InvitationIdSchema }))
  .output(InvitationRevocationSchema);

const INVITATION_CREATION_ADVICE =
  'an address with a pending workspace invitation is refused with already_invited, so check `list` with sender `me` after a lost response, and on invitation_limit report when to retry';

export const createInvitation = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/invitations',
    operationId: 'workspaces_invitations_create',
    summary: 'Invite someone to a workspace or document',
    description: `Emails a link to join the workspace (\`kind: workspace\`) or open one document (\`kind: document\`), valid ${INVITATION_LIFETIME_DAYS} days for the verified address it was sent to; \`invitationUrl\` can also be shared. After a lost response, check \`workspaces_invitations_list\` (\`sender=me\`, \`status=pending\`, same \`kind\`) before retrying.\n\nA \`409\` \`RECIPIENT_IS_MEMBER\` means change their access instead; \`RECIPIENT_IS_GUEST\` gives a \`userId\` for \`brains_documents_access_add\`; \`ALREADY_INVITED\` gives managers the pending \`invitationId\`.`,
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: invitationKinds(
      workspaceRequirementByInput(
        WorkspaceInvitationCreationInputSchema,
        'workspaceRole',
        {
          byValue: {
            member: workspaceAction(
              inviteMembers,
              'Owners, Admins and Members have `can_invite_members`. Members also need an email address at an approved company domain.',
              { eachSelectedBrain: true },
            ),
            admin: workspaceAction(manageMembers, 'Owners and Admins have `can_manage_members`.', {
              eachSelectedBrain: true,
            }),
          },
        },
        `Members can invite only people at their own approved domain. Other addresses return \`OUTSIDE_COMPANY_DOMAINS\`. You must be able to view and share every selected brain. Grant Viewer or Editor access for each. If the workspace has a per-seat subscription, accepting an invitation can add a paid seat (see \`invitations_accept\`).`,
      ),
      {
        requires: fileInvitationMutation,
        text: `Requires \`can_discover\` on the workspace and \`can_share\` on the document. Inaccessible documents return \`404\`. Missing share permissions return \`403\`. Read-only workspaces return \`403\` until an Owner subscribes.`,
      },
      INVITATION_SEND_LIMITS,
    ),
    stability: 'beta',
    effect: 'create',
    mcp: {
      fixed: { kind: 'workspace' },
      summary: `Invite a person by email to a workspace; ${INVITATION_CREATION_ADVICE}`,
    },
  },
)
  .errors({
    FORBIDDEN: {},
    ...BRAIN_ACCESS_CAUSES,
    ...causes(
      'OUTSIDE_COMPANY_DOMAINS',
      'PERSONAL_WORKSPACE',
      'COMPANY_DOMAIN_REQUIRED',
      'RECIPIENT_IS_MEMBER',
      'RECIPIENT_IS_GUEST',
      'ALREADY_INVITED',
      'INVITATION_LIMIT',
      'MEMBER_LIMIT',
      'CONCURRENT_OPERATION',
    ),
  })
  .input(UnifiedInvitationCreationInputSchema)
  .output(InvitationCreationSchema);

const INVITATION_RESEND_LIMITS = `Each workspace can resend up to ${INVITATION_RESENDS_PER_EMAIL_PER_HOUR} invitations per hour to one address. You can resend up to ${INVITATION_RESENDS_PER_INVITER_PER_HOUR} per hour across workspaces. Exceeding either limit returns \`INVITATION_LIMIT\` with \`retryAt\`.`;

export function invitationResendPermission(unknownInvitation: string) {
  return invitationKinds(
    workspaceAction(manageMembers, 'You must be able to view and share each selected brain.', {
      workspaceFrom: 'invitation.workspaceId',
      eachSelectedBrain: true,
    }),
    {
      requires: fileInvitationMutation,
      text: 'Requires `can_discover` on the workspace and `can_share` on the document. Inaccessible documents return `404`. Missing share permissions return `403`. Read-only workspaces return `403` until an Owner subscribes.',
    },
    `${unknownInvitation} ${INVITATION_RESEND_LIMITS}`,
  );
}

export const INVITATION_RESEND_ERRORS = {
  FORBIDDEN: {},
  ...BRAIN_ACCESS_CAUSES,
  ...causes(
    'PERSONAL_WORKSPACE',
    'INVITATION_LIMIT',
    'INVITATION_UNUSABLE',
    'MEMBER_LIMIT',
    'CONCURRENT_OPERATION',
  ),
};

export const resendInvitation = procedure(
  {
    method: 'POST',
    path: '/v1/invitations/{invitationId}/resend',
    operationId: 'invitations_resend',
    summary: 'Resend a pending invitation',
    description: `Resends a pending invitation and makes you the sender. Expired invitations qualify if no newer invitation replaced them. A workspace invitation keeps its link and expires in ${INVITATION_LIFETIME_DAYS} days. A document invitation gets a new link that invalidates the old one. Returns \`200\` with the existing invitation.\n\nA rate limit (\`INVITATION_LIMIT\`) includes \`retryAt\`. \`INVITATION_UNUSABLE\` means the invitation is no longer pending.`,
  },
  {
    credentials: 'api-client',
    permission: invitationResendPermission(
      'An unknown invitation or mismatched `kind` returns `404`.',
    ),
    stability: 'beta',
    effect: 'action',
    mcp: {
      summary:
        'Resend a pending invitation, keeping its link and renewing its expiry; on invitation_limit report retryAt, and on another conflict check the invitation list',
      fixed: { kind: 'workspace' },
    },
  },
)
  .errors(INVITATION_RESEND_ERRORS)
  .input(
    z.strictObject({
      invitationId: InvitationIdSchema,
      kind: z.enum(['workspace', 'document']).optional().meta({
        description:
          'Only resend invitations of this type. A mismatch returns `404`. Omit to allow either type.',
      }),
    }),
  )
  .output(InvitationCreationSchema);

const brainLifecycleSettlingText =
  'A pending access change returns `503` (`MEMBERSHIP_PENDING`). Follow `Retry-After`. `BRAIN_ACCESS_BLOCKED` requires resolving an earlier access error first. If access changes during the request, review the latest access before retrying (`412`).';

export const deleteBrainProcedure = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: '/v1/brains/{brainId}',
    operationId: 'brains_delete',
    summary: 'Delete a brain',
    description:
      'Deletes the brain, removes all members and cancels pending document invitations. The server retains the data. Active sessions disconnect and the published site goes offline shortly afterward. Use the stable brain ID and pass `expectedWorkspaceId` to require that the brain still belongs to the specified workspace. Omit the request body.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_delete'),
      text: `Requires \`can_delete\` on the brain (Owners only) and \`can_discover\` on its workspace. Without \`can_view\`, the API returns \`404\`. ${brainLifecycleSettlingText}`,
    },
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({
    FORBIDDEN: {},
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: {},
    PRECONDITION_FAILED: {},
    ...causes('BRAIN_ACCESS_BLOCKED', 'CONCURRENT_OPERATION'),
  })
  .input(
    z.strictObject({
      params: z.strictObject({ brainId: BrainPathIdSchema }),
      query: z
        .strictObject({
          expectedWorkspaceId: WorkspaceIdSchema.optional().meta({
            description:
              'Workspace ID only. An inaccessible brain returns `404`. For a visible brain, deletion fails with `412` if the current workspace ID differs. This check cannot detect a transfer out and back to the same workspace.',
          }),
        })
        .optional(),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(BrainLifecycleSchema);

const transferAccessText =
  'Only target workspace members keep brain roles; direct shares stay for them and Guests who accepted an invitation to this brain; everyone else loses access. You stay an Owner, and no invitations are sent.';

export const previewBrainTransfer = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/transfers/preview',
    operationId: 'brains_transfers_preview',
    summary: 'Preview brain transfer access changes',
    description: `Previews how moving the brain to \`targetWorkspaceId\` with the selected \`audience\` would affect access. Makes no changes. Pass \`preview\` to \`brains_transfer\`.\n\n${transferAccessText}`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainTransfer,
      text: 'Like `brains_transfer`, requires `can_delete` on the brain (Owners only), `can_discover` on its workspace and `can_create_brains` on the target workspace.',
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    FORBIDDEN: {},
    ...BRAIN_ACCESS_CAUSES,
    ...causes('SAME_WORKSPACE'),
  })
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      targetWorkspaceId: WorkspaceIdSchema.meta({
        description: 'Destination workspace ID only.',
      }),
      audience: BrainAudienceSchema.meta({
        description:
          'Choose `team` for all members of the destination workspace or `restricted` for assigned roles only. Personal workspaces require `restricted`.',
      }),
    }),
  )
  .output(BrainTransferPreviewSchema);

export const transferBrain = procedure(
  {
    method: 'POST',
    path: '/v1/brains/{brainId}/transfer',
    operationId: 'brains_transfer',
    summary: 'Transfer a brain to another workspace',
    description: `Moves the brain, with content, files and site, to another workspace, keeping its ID; \`alias\` sets a new alias and old ones stop working. Send the \`preview\` from \`brains_transfers_preview\` for the same target and audience, or a new one after \`PREVIEW_CHANGED\`.\n\n${transferAccessText} Pending document invitations are cancelled.`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainTransfer,
      text: `Requires \`can_delete\` on the brain (Owners only), \`can_discover\` on its workspace and \`can_create_brains\` on the target workspace.\n\nRefusals name their cause: \`PREVIEW_CHANGED\`, \`ALIAS_TAKEN\`, \`PLAN_LIMIT\`, \`WORKSPACE_READ_ONLY\` or \`SAME_WORKSPACE\`. For \`BILLING_UNAVAILABLE\`, follow \`Retry-After\`. ${brainLifecycleSettlingText}`,
    },
    stability: 'stable',
    effect: 'action',
    mcp: { retired: RETIRED_OPERATION_ID },
  },
)
  .errors({
    FORBIDDEN: {},
    ...BRAIN_ACCESS_CAUSES,
    PRECONDITION_FAILED: {},
    SERVICE_UNAVAILABLE: {},
    ...causes(
      'PREVIEW_CHANGED',
      'ALIAS_TAKEN',
      'PLAN_LIMIT',
      'WORKSPACE_READ_ONLY',
      'SAME_WORKSPACE',
      'BRAIN_ACCESS_BLOCKED',
      'BILLING_UNAVAILABLE',
      'CONCURRENT_OPERATION',
    ),
  })
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      targetWorkspaceId: WorkspaceIdSchema.meta({
        description: 'Destination workspace ID only.',
      }),
      alias: AliasSchema.optional().meta({
        description:
          'Alias for the brain in the target workspace (lowercase letters and digits separated by single hyphens). Defaults to its current alias.',
      }),
      audience: BrainAudienceSchema.meta({
        description:
          'Use the same audience as the preview. `team` gives all members of the destination workspace access. `restricted` limits access to assigned roles.',
      }),
      preview: z.string().min(1).max(200).meta({
        description:
          'Value of `preview` from `brains_transfers_preview` for this destination and audience.',
      }),
    }),
  )
  .output(CloudBrainAnswerSchema);

export const deleteWorkspace = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: '/v1/workspaces/{workspaceId}',
    operationId: 'workspaces_delete',
    summary: 'Delete a workspace',
    description: [
      'Deletes the workspace for good; pass its name as `confirmation` and send no body. A `200` means access to it and its brains has ended; pending invitations and approved domains go, and sessions and sites shut down soon after. Any Stripe subscription is cancelled without refund.',
      `A JSON body, even \`{}\`, returns \`400\`. Over ${WORKSPACE_DELETION_BRAIN_LIMIT} brains returns \`409\` (\`DELETION_LIMIT\`); contact support@inkeep.com. After \`504\`, retry the same request.`,
    ].join('\n\n'),
  },
  {
    credentials: 'api-client',
    permission: workspaceAction(
      deleteWorkspaceAction,
      'Only Owners can delete a workspace. A mismatched `confirmation` returns `400`. If brain creation is in progress (`CONCURRENT_OPERATION`), retry after setup finishes.',
      {
        replayAdmittedBecause:
          'only the person who deleted the workspace gets the original response. Everyone else gets `404`.',
      },
    ),
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesOrSubscriptionCancelledSchema.optional() },
    FORBIDDEN: {},
    NOT_FOUND: errorWithProblemTypeOnly(
      z
        .union([
          WorkspaceSubscriptionCancelledSchema.extend({
            resource: z
              .literal('workspace')
              .meta({
                description: 'The missing or inaccessible workspace.',
              })
              .optional(),
          }).meta({
            id: 'CancelledWorkspaceNotFound',
            description: 'The workspace became unavailable after Stripe canceled its subscription.',
          }),
          ScopeNotFoundSchema,
        ])
        .meta({
          id: 'WorkspaceDeletionNotFound',
          description:
            'The missing resource. Check `subscriptionCancelled` to see whether the workspace became unavailable after cancellation.',
        }),
    ),
    PAYLOAD_TOO_LARGE: {},
    UNSUPPORTED_MEDIA_TYPE: {},
    INTERNAL_SERVER_ERROR: {},
    SERVICE_UNAVAILABLE: {},
    GATEWAY_TIMEOUT: {},
    ...causes(
      'DELETION_LIMIT',
      'BILLING_NOT_CONFIGURED',
      'BRAIN_ACCESS_BLOCKED',
      'DELETION_FAILED',
      'DELETION_INCOMPLETE',
      'CONCURRENT_OPERATION',
      'ADMINISTRATOR_REQUIRED',
    ),
  })
  .input(
    z.strictObject({
      params: z.strictObject({ workspaceId: WorkspaceRefSchema }),
      query: z.strictObject({
        confirmation: NameSchema.meta({
          description:
            'Exact workspace display name. Required on retries, even though the server skips the comparison after deletion.',
        }),
      }),
      headers: z
        .record(z.string(), z.union([z.string(), z.array(z.string()), z.undefined()]))
        .optional(),
      body: z.undefined().optional(),
    }),
  )
  .output(WorkspaceDeletionReceiptSchema);

const billingPermission = workspaceAction(
  manageBilling,
  'Only workspace Owners can make this change in the web app. Access tokens return `BROWSER_SESSION_REQUIRED`.',
);

const billingUnavailableText =
  'Retry a `503` shortly; for a `500`, give its `x-request-id` to support@inkeep.com.';

const trialBillingUnreadableText =
  'A `500` will not succeed on retry; give its `x-request-id` to support@inkeep.com.';

const trialChangeRefusalText = `New subscriptions can take a few seconds to appear after Checkout. Changing a trial requires billing (\`BILLING_NOT_CONFIGURED\`), a free plan (\`NO_FREE_PLAN\`), no paid subscription (\`PAID_SUBSCRIPTION\`) and an unexpired trial (\`TRIAL_ENDED\`). ${billingUnavailableText}`;

export const getWorkspaceTrial = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/trial',
    operationId: 'workspaces_trial_get',
    summary: 'Get free trial status',
    description: `Returns the trial’s \`status\`, \`endsAt\` and \`planId\`. An Owner can resume a trial with \`status: left\` until \`endsAt\`. Returns \`404\` if the workspace has no active trial or trial it can resume. ${trialBillingUnreadableText}`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_discover' },
      },
      text: 'Requires `can_discover` on the workspace (Owners, Admins and Members).',
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema }))
  .output(WorkspaceTrialSchema);

export const updateWorkspaceTrial = procedure(
  {
    method: 'PATCH',
    path: '/v1/workspaces/{workspaceId}/trial',
    operationId: 'workspaces_trial_update',
    summary: 'Leave or rejoin the free trial',
    description: `Updates the trial and returns its status. Leaving applies the free plan’s limits at once and keeps every brain; rejoining resumes the trial until its original end, with no card. Sending the current status changes nothing.\n\n${trialChangeRefusalText}`,
  },
  {
    permission: billingPermission,
    credentials: 'browser-session',
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({
    FORBIDDEN: {},
    ...causes(
      'BROWSER_SESSION_REQUIRED',
      'BILLING_NOT_CONFIGURED',
      'NO_FREE_PLAN',
      'PAID_SUBSCRIPTION',
      'TRIAL_ENDED',
    ),
  })
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      status: z.enum(PUBLIC_TRIAL_STATUSES).meta({
        description:
          'Use `left` to switch to the free plan or `active` to rejoin an unexpired trial.',
      }),
    }),
  )
  .output(WorkspaceTrialSchema);

export const createWorkspaceBillingPortal = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/billing/portal',
    operationId: 'workspaces_billing_portal_create',
    summary: 'Open the Stripe customer portal',
    description: `Returns a short-lived Stripe portal URL where Owners update payment details, view invoices, change billing periods or cancel; Stripe returns to Billing settings. \`switchTo: year\` opens the annual billing confirmation.\n\nA \`409\` gives \`SWITCH_AFTER_TRIAL\` (Checkout opened in the trial’s last 48 hours; wait for \`retryAt\`), \`PERIOD_NOT_OFFERED\`, \`NOT_SWITCHABLE\` or \`NO_BILLING_ACCOUNT\`. ${billingUnavailableText}`,
  },
  {
    permission: billingPermission,
    credentials: 'browser-session',
    stability: 'beta',
    effect: 'create',
  },
)
  .errors({
    FORBIDDEN: {},
    ...causes(
      'BROWSER_SESSION_REQUIRED',
      'NO_BILLING_ACCOUNT',
      'BILLING_NOT_CONFIGURED',
      'PERIOD_NOT_OFFERED',
      'NOT_SWITCHABLE',
      'SWITCH_AFTER_TRIAL',
    ),
  })
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      switchTo: z.enum(['year']).optional().meta({
        description:
          'Set `year` to switch from monthly to annual billing at the plan’s yearly price. Omit to open the portal home page.',
      }),
    }),
  )
  .output(BillingSessionSchema);

export const createWorkspaceBillingCheckout = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/billing/checkout',
    operationId: 'workspaces_billing_checkout_create',
    summary: 'Add a card with Stripe Checkout',
    description: `Returns a Stripe Checkout URL to subscribe to the workspace type’s paid plan, monthly by default; per-seat plans charge one seat per active member. Only the newest page accepts payment; the same request in the same UTC hour returns it while it is open and billing details are unchanged. Billing starts no earlier than a trial’s original end.\n\nA \`409\` gives \`ALREADY_SUBSCRIBED\` (use the portal), \`BILLING_NOT_CONFIGURED\` or \`PERIOD_NOT_OFFERED\`. ${billingUnavailableText}`,
  },
  {
    permission: billingPermission,
    credentials: 'browser-session',
    stability: 'beta',
    effect: 'create',
    idempotent: true,
  },
)
  .errors({
    FORBIDDEN: {},
    ...causes(
      'BROWSER_SESSION_REQUIRED',
      'BILLING_NOT_CONFIGURED',
      'ALREADY_SUBSCRIBED',
      'PERIOD_NOT_OFFERED',
    ),
  })
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      period: z.enum(PLAN_PRICE_PERIODS).optional().meta({
        description:
          'Billing period. Use `month` (default) or `year` to select the corresponding price from the plan’s `prices`.',
      }),
    }),
  )
  .output(BillingSessionSchema);

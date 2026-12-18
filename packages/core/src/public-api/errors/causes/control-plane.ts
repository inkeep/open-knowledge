import * as z from 'zod';
import { ACCOUNT_NAME_MAX_LENGTH } from '../../../account-name.ts';
import { WORKSPACE_DELETION_BRAIN_LIMIT } from '../../../public-api-values.ts';
import { InvitationIdSchema } from '../../../resource-ids.ts';
import { SettingsFileProblemSchema } from '../../../settings/wire.ts';
import { RequiredBrainPermissionSchema } from '../../brain-permissions.ts';
import { BrainReferenceSchema } from '../../brain-reference.ts';
import { responseEnum } from '../../response-enum.ts';
import { defineCause } from './define.ts';
import { STRANDED_ASSET_FIELDS } from './write-progress.ts';

const subscriptionCanceled = z.literal(true).meta({
  description:
    'Stripe already canceled the workspace subscription, without a refund, before this failure. Retrying does not cancel or charge again.',
});

export const COMPANY_DOMAIN_REFUSALS = [
  'not_your_email_domain',
  'email_unverified',
  'domain_not_proven',
  'school_domain',
] as const;

const INVITATION_LIMITS = [
  'workspace',
  'email',
  'inviter',
  'email_resends',
  'inviter_resends',
  'guest_lookups',
] as const;

export const SEAT_REFUSALS = ['payment_failed', 'billing_blocked'] as const;

const SettingsFileLocationSchema = z
  .object({
    file: SettingsFileProblemSchema.shape.file,
    line: SettingsFileProblemSchema.shape.line,
    column: SettingsFileProblemSchema.shape.column,
  })
  .meta({ id: 'SettingsFileLocation', description: 'Where to fix the local settings file.' });

export const CONTROL_PLANE_CAUSES = {
  CARD_REFUSED: defineCause('CARD_REFUSED', {
    status: 400,
    retryable: false,
    summary:
      'The page preview card is not valid. Send a 1200 × 630 PNG of at most 1 MiB, or omit `card`.',
    legacyReason: 'card_refused',
  }),
  ALIAS_TAKEN: defineCause('ALIAS_TAKEN', {
    status: 409,
    retryable: false,
    summary: 'Another brain or workspace already uses the alias. Choose a different alias.',
    legacyReason: 'alias_taken',
  }),
  PLAN_LIMIT: defineCause('PLAN_LIMIT', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'The workspace reached a limit of its plan. Reduce usage below the limit or ask a workspace Owner to upgrade the plan.',
    data: {
      limit: z.string().meta({
        description:
          'The plan limit reached, by usage measure ID. `brainCount` limits the number of brains in the workspace. Treat an unknown value as a plan limit.',
      }),
      maximum: z
        .number()
        .int()
        .nonnegative()
        .meta({ description: 'How many the current plan allows.' }),
    },
    legacyReason: 'plan_limit',
  }),
  WORKSPACE_READ_ONLY: defineCause('WORKSPACE_READ_ONLY', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'The workspace is read-only because its plan or trial ended. A workspace Owner can subscribe in **Billing** to restore write access.',
    data: {
      permission: RequiredBrainPermissionSchema,
      ...STRANDED_ASSET_FIELDS,
    },
    legacyReason: 'workspace_read_only',
  }),
  BILLING_UNAVAILABLE: defineCause('BILLING_UNAVAILABLE', {
    status: 503,
    retryable: true,
    summary:
      'Billing for the workspace is still updating or could not be reached, so the request could not be checked.',
    data: {
      seat: z.literal(true).optional().meta({
        description:
          'Present when the payment for your seat in the workspace could not be checked.',
      }),
    },
    legacyReason: (data) => (data.seat === true ? 'seat_billing_unavailable' : 'billing_updating'),
  }),
  BROWSER_SESSION_REQUIRED: defineCause('BROWSER_SESSION_REQUIRED', {
    status: 403,
    retryable: false,
    summary: 'This action is only available in the web app. Access tokens are not accepted.',
    legacyReason: 'browser_session_required',
  }),
  COMPANY_DOMAIN_REQUIRED: defineCause('COMPANY_DOMAIN_REQUIRED', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'Members need an email address at an approved company domain to send invitations. Ask a workspace Owner or Admin to send the invitation.',
    legacyReason: 'company_domain_required',
  }),
  TEAM_WORKSPACE_REQUIRED: defineCause('TEAM_WORKSPACE_REQUIRED', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'A Personal workspace has only one person. Use a Team workspace for members, invitations, sharing and company access.',
    legacyReason: 'team_workspace_required',
  }),
  BILLING_NOT_CONFIGURED: defineCause('BILLING_NOT_CONFIGURED', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'Billing, or the requested plan, is not available on this deployment. Contact support@openknowledge.com.',
    legacyReason: 'billing_not_configured',
  }),
  NO_BILLING_ACCOUNT: defineCause('NO_BILLING_ACCOUNT', {
    status: 409,
    retryable: false,
    summary:
      'The workspace has no Stripe customer account yet. A workspace Owner can add a card in **Billing** to create it.',
    legacyReason: 'no_billing_account',
  }),
  LAST_OWNER: defineCause('LAST_OWNER', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'A workspace or brain must keep at least one Owner. Assign another Owner before removing the last one or changing their role.',
    legacyReason: 'last_owner',
  }),
  LAST_BRAIN_OWNER: defineCause('LAST_BRAIN_OWNER', {
    status: 409,
    retryable: false,
    summary:
      'You are the only Owner of each brain in `brains`. Assign another Owner to each one or delete it before leaving.',
    data: {
      brains: z
        .array(BrainReferenceSchema)
        .min(1)
        .meta({ description: 'Brains where you are the only Owner.' }),
    },
    legacyReason: 'last_brain_owner',
  }),
  SOLE_BRAIN_OWNER: defineCause('SOLE_BRAIN_OWNER', {
    status: 409,
    retryable: false,
    summary:
      'This person is the only Owner of one or more brains, and only a workspace Owner can take them over. Ask a workspace Owner to remove them.',
    data: {
      brainCount: z.number().int().positive().meta({
        description: 'Number of brains where this person is the only Owner.',
      }),
    },
    legacyReason: 'sole_brain_owner',
  }),
  SELF: defineCause('SELF', {
    status: 400,
    retryable: false,
    capability: true,
    summary: 'You cannot remove yourself with this operation. Use `workspaces_leave` instead.',
    legacyReason: 'self',
  }),
  MEMBER_REMOVED: defineCause('MEMBER_REMOVED', {
    status: 409,
    retryable: false,
    capability: true,
    summary:
      'This person is no longer a workspace member. Invite them back to the workspace before assigning a role.',
    legacyReason: 'member_removed',
  }),
  MEMBERS_INELIGIBLE: defineCause('MEMBERS_INELIGIBLE', {
    status: 409,
    retryable: false,
    summary:
      'Only active workspace members can receive this access. Remove the people in `userIds` from the request or make them active members. No permission changed.',
    data: {
      userIds: z.array(z.string().min(1)).min(1).optional().meta({
        description: 'IDs of the people who are not active workspace members, when known.',
      }),
    },
    legacyReason: 'members_ineligible',
  }),
  MEMBER_LIMIT: defineCause('MEMBER_LIMIT', {
    status: 409,
    retryable: false,
    summary:
      'The workspace, brain or document reached the most people it can hold or change at once. Remove someone, or change fewer people.',
    data: {
      maximum: z
        .number()
        .int()
        .positive()
        .optional()
        .meta({ description: 'How many people it allows, when known.' }),
    },
    legacyReason: null,
  }),
  ALREADY_INVITED: defineCause('ALREADY_INVITED', {
    status: 409,
    retryable: false,
    summary:
      'This address already has a pending invitation to the workspace. No new invitation was sent.',
    data: {
      invitationId: InvitationIdSchema.optional().meta({
        description:
          'ID of the invitation you can resend. Only people who can manage members receive it.',
      }),
    },
    legacyReason: 'already_invited',
  }),
  RECIPIENT_IS_MEMBER: defineCause('RECIPIENT_IS_MEMBER', {
    status: 409,
    retryable: false,
    summary: 'This email belongs to an active workspace member. No invitation was sent.',
    legacyReason: 'recipient_is_member',
  }),
  RECIPIENT_IS_GUEST: defineCause('RECIPIENT_IS_GUEST', {
    status: 409,
    retryable: false,
    summary:
      'The recipient is already a workspace Guest. Pass `userId` to `brains_documents_access_add` to share the document directly. No invitation was sent.',
    data: {
      userId: z.string().min(1).meta({
        description: 'The Guest’s user ID for `brains_documents_access_add`.',
      }),
    },
    legacyReason: 'recipient_is_guest',
  }),
  INVITATION_REQUIRED: defineCause('INVITATION_REQUIRED', {
    status: 409,
    retryable: false,
    summary:
      'The people in `userIds` are not active workspace members or Guests who accepted a document invitation in this brain. Invite each by email with `workspaces_invitations_create` (`kind: document`). No access changed.',
    data: {
      userIds: z.array(z.string().min(1)).min(1).meta({
        description: 'IDs of users who need an email invitation before you can share with them.',
      }),
    },
    legacyReason: 'invitation_required',
  }),
  INVITATION_LIMIT: defineCause('INVITATION_LIMIT', {
    status: 409,
    retryable: true,
    summary:
      'You reached an invitation limit. `limit` says which limit, and `retryAt` when it resets.',
    data: {
      limit: responseEnum(INVITATION_LIMITS, {
        description:
          'The limit reached: `workspace`, `email` and `inviter` count invitations per 24 hours by the workspace, to one address and by you; `email_resends` and `inviter_resends` count hourly resends; `guest_lookups` counts document invitation lookups. Treat an unknown value as an invitation limit.',
      }),
      maximum: z.number().int().meta({ description: 'How many the limit allows.' }),
      retryAt: z.iso.datetime().meta({ description: 'When the limit resets.' }),
    },
    legacyReason: 'invitation_limit',
  }),
  INVITATION_UNUSABLE: defineCause('INVITATION_UNUSABLE', {
    status: 409,
    retryable: false,
    summary:
      'The invitation expired, was canceled or was already answered, or the sender lost permission to invite people. Ask for a new invitation.',
    legacyReason: 'invitation_unusable',
  }),
  DOCUMENT_INVITATION_DECLINE_UNSUPPORTED: defineCause('DOCUMENT_INVITATION_DECLINE_UNSUPPORTED', {
    status: 409,
    retryable: false,
    summary:
      'Document invitations cannot be declined. Leave the invitation unanswered or ask the sender to cancel it.',
    legacyReason: null,
  }),
  INVITATION_ANSWERED: defineCause('INVITATION_ANSWERED', {
    status: 409,
    retryable: false,
    summary:
      'The recipient already accepted or declined this invitation, so it cannot be canceled. Refresh the list to see its status.',
    legacyReason: 'invitation_answered',
  }),
  SEAT_BILLING_REFUSED: defineCause('SEAT_BILLING_REFUSED', {
    status: 409,
    retryable: false,
    summary:
      'Paying for your seat failed or is blocked by a billing issue. The invitation stays valid. `seatRefusal` says which.',
    data: {
      seatRefusal: z.enum(SEAT_REFUSALS).meta({
        description:
          '`payment_failed` means Stripe could not charge the workspace; try again after a workspace Owner updates the payment method. `billing_blocked` means a billing issue needs support; ask a workspace Owner to contact support@openknowledge.com.',
      }),
    },
    legacyReason: (data) =>
      data.seatRefusal === 'billing_blocked' ? 'seat_billing_blocked' : 'seat_payment_failed',
  }),
  NO_FREE_PLAN: defineCause('NO_FREE_PLAN', {
    status: 409,
    retryable: false,
    summary: 'Ending or resuming a trial needs a free plan, and this workspace has none.',
    legacyReason: 'no_free_plan',
  }),
  PAID_SUBSCRIPTION: defineCause('PAID_SUBSCRIPTION', {
    status: 409,
    retryable: false,
    summary:
      'A paid subscription sets the workspace plan, so the trial cannot change until it ends.',
    legacyReason: 'paid_subscription',
  }),
  TRIAL_ENDED: defineCause('TRIAL_ENDED', {
    status: 409,
    retryable: false,
    summary: 'The workspace has no current trial: it expired or the workspace never had one.',
    legacyReason: 'trial_ended',
  }),
  ALREADY_SUBSCRIBED: defineCause('ALREADY_SUBSCRIBED', {
    status: 409,
    retryable: false,
    summary:
      'The workspace already has a subscription, possibly unpaid or incomplete. A workspace Owner can manage it with `workspaces_billing_openPortal`.',
    legacyReason: 'already_subscribed',
  }),
  INTERVAL_NOT_OFFERED: defineCause('INTERVAL_NOT_OFFERED', {
    status: 409,
    retryable: false,
    summary:
      'The plan has no price for the requested billing interval. Choose an `interval` listed in `prices`.',
    legacyReason: 'interval_not_offered',
  }),
  NOT_SWITCHABLE: defineCause('NOT_SWITCHABLE', {
    status: 409,
    retryable: false,
    summary:
      'The subscription cannot switch billing periods now. Switching needs an active or trialing subscription on a different period, with no overdue payment, pending change or cancellation.',
    legacyReason: 'not_switchable',
  }),
  SWITCH_AFTER_TRIAL: defineCause('SWITCH_AFTER_TRIAL', {
    status: 409,
    retryable: false,
    summary:
      'The workspace must finish its trial, which ends at `retryAt`, before it can switch to annual billing.',
    data: {
      retryAt: z.iso.datetime().meta({ description: 'When the workspace trial ends.' }),
    },
    legacyReason: 'switch_after_trial',
  }),
  ADMINISTRATOR_REQUIRED: defineCause('ADMINISTRATOR_REQUIRED', {
    status: 409,
    retryable: false,
    summary:
      'A workspace Admin or support needs to resolve a membership or sharing issue first. Ask an Admin to check membership and sharing limits, or contact support@openknowledge.com.',
    legacyReason: 'administrator_required',
  }),
  SETTINGS_UNREADABLE: defineCause('SETTINGS_UNREADABLE', {
    status: 409,
    retryable: false,
    capability: true,
    data: { location: SettingsFileLocationSchema.optional() },
    summary: 'The saved settings or theme could not be read, so nothing changed.',
    legacyReason: 'settings_unreadable',
  }),
  ACCOUNT_ACTIVE: defineCause('ACCOUNT_ACTIVE', {
    status: 409,
    retryable: false,
    summary: 'The account is already active. Only a deactivated account can be reactivated.',
    legacyReason: 'account_active',
  }),
  SESSION_BEFORE_DEACTIVATION: defineCause('SESSION_BEFORE_DEACTIVATION', {
    status: 409,
    retryable: false,
    summary:
      'You signed in before the account was deactivated. Sign out of the web app and sign back in.',
    legacyReason: 'session_before_deactivation',
  }),
  BRAIN_ACCESS_BLOCKED: defineCause('BRAIN_ACCESS_BLOCKED', {
    status: 409,
    retryable: false,
    summary:
      'Access cannot change because an earlier access update failed. If the problem persists, contact support@openknowledge.com with the `x-request-id` response header.',
    data: {
      brainId: z
        .string()
        .min(1)
        .optional()
        .meta({ description: 'ID of the affected brain, when available.' }),
      subscriptionCanceled: subscriptionCanceled.optional(),
    },
    legacyReason: 'brain_access_blocked',
  }),
  WORKSPACE_MEMBERSHIP_LIMIT: defineCause('WORKSPACE_MEMBERSHIP_LIMIT', {
    status: 409,
    retryable: false,
    summary:
      'You reached the most workspaces an account can belong to. Leave a workspace before joining another. Workspace Admins cannot raise this limit.',
    legacyReason: 'workspace_membership_limit',
  }),
  PERSONAL_WORKSPACE_LIMIT: defineCause('PERSONAL_WORKSPACE_LIMIT', {
    status: 409,
    retryable: false,
    summary: 'You already have a Personal workspace. Each account can have one.',
    legacyReason: 'personal_workspace_limit',
  }),
  ACCOUNT_LIMIT: defineCause('ACCOUNT_LIMIT', {
    status: 409,
    retryable: false,
    summary:
      'You reached an account limit. Delete an item before adding another. `limit` names the resource and `maximum` the allowed count.',
    data: {
      limit: z.string().meta({
        description:
          'The account limit reached, such as `themes`. Treat an unknown value as an account limit.',
      }),
      maximum: z
        .number()
        .int()
        .meta({ description: 'How many items of this kind the account can store.' }),
    },
    legacyReason: 'account_limit',
  }),
  NAME_TOO_LONG: defineCause('NAME_TOO_LONG', {
    status: 400,
    retryable: false,
    summary: `The trimmed name is longer than ${ACCOUNT_NAME_MAX_LENGTH} characters and is not your sign-in name. Choose a shorter name.`,
    legacyReason: 'name_too_long',
  }),
  NAME_CHANGE_LIMIT: defineCause('NAME_CHANGE_LIMIT', {
    status: 429,
    retryable: true,
    summary:
      'Your account reached its 24-hour limit on profile updates, so your name cannot change until `retryAt`. The request saved nothing; a request changing only `imageSource` still works.',
    data: {
      maximum: z.number().int().meta({
        description:
          'How many times in a 24-hour window a profile change can be shared with the brains you belong to. A change shared with several brains counts once.',
      }),
      retryAt: z.iso.datetime().meta({ description: 'When the limit resets.' }),
    },
    legacyReason: null,
  }),
  COMPANY_DOMAIN_REFUSED: defineCause('COMPANY_DOMAIN_REFUSED', {
    status: 409,
    retryable: false,
    summary: 'The email domain cannot be approved as a company domain. `domainRefusal` says why.',
    data: {
      domainRefusal: z.enum(COMPANY_DOMAIN_REFUSALS).meta({
        description:
          'Why the domain is ineligible: `not_your_email_domain` (not your email domain), `email_unverified` (verify your email first), `domain_not_proven` (sign in with Google Workspace and confirm `companyDomain` in `me_get`) or `school_domain` (a school domain, such as `.edu`, `.ac.uk` or `.k12.ca.us`).',
      }),
    },
    legacyReason: null,
  }),
  OUTSIDE_COMPANY_DOMAINS: defineCause('OUTSIDE_COMPANY_DOMAINS', {
    status: 403,
    retryable: false,
    summary:
      'Members can only invite people at their own approved company domain. Ask a workspace Owner or Admin to send this invitation.',
    legacyReason: 'outside_company_domains',
  }),
  DELETION_FAILED: defineCause('DELETION_FAILED', {
    status: 409,
    retryable: false,
    summary:
      'The workspace was not deleted after its subscription was canceled. Contact support@openknowledge.com to finish deleting it.',
    data: { subscriptionCanceled },
    legacyReason: 'deletion_failed',
  }),
  DELETION_INCOMPLETE: defineCause('DELETION_INCOMPLETE', {
    status: 503,
    retryable: true,
    summary:
      'The workspace subscription was canceled, but the workspace itself was not deleted yet.',
    data: { subscriptionCanceled },
    legacyReason: null,
  }),
  DELETION_LIMIT: defineCause('DELETION_LIMIT', {
    status: 409,
    retryable: false,
    summary: `The workspace holds more than ${WORKSPACE_DELETION_BRAIN_LIMIT} brains, the self-service deletion limit. Contact support@openknowledge.com.`,
    legacyReason: 'workspace_deletion_limit',
  }),
  PREVIEW_CHANGED: defineCause('PREVIEW_CHANGED', {
    status: 409,
    retryable: false,
    summary:
      'Who can open the brain, or who is in the target workspace, changed since `preview` was read. Nothing changed. Read `brains_previewTransfer` again and send its new `preview`.',
    legacyReason: 'preview_changed',
  }),
  SAME_WORKSPACE: defineCause('SAME_WORKSPACE', {
    status: 409,
    retryable: false,
    summary: 'The brain is already in the target workspace.',
    legacyReason: 'same_workspace',
  }),
  CURRENT_SESSION: defineCause('CURRENT_SESSION', {
    status: 409,
    retryable: false,
    summary: 'The session making this request cannot end itself here. Sign out instead.',
    legacyReason: null,
  }),
  NAME_TAKEN: defineCause('NAME_TAKEN', {
    status: 409,
    retryable: false,
    summary: 'Another item already has that name. Choose a different name.',
    legacyReason: null,
  }),
  BRAIN_SETTING_UP: defineCause('BRAIN_SETTING_UP', {
    status: 409,
    retryable: true,
    capability: true,
    summary: 'The brain is still being set up.',
    data: STRANDED_ASSET_FIELDS,
    legacyReason: 'brain_setting_up',
  }),
  RENAME_INCOMPLETE: defineCause('RENAME_INCOMPLETE', {
    status: 503,
    retryable: true,
    retryInstruction:
      'Retry after the delay in `Retry-After`, leaving out `alias` when `applied` names it, so a newer alias is not overwritten.',
    summary: 'The rename did not finish. `applied` names any alias change already saved.',
    data: {
      applied: z
        .strictObject({ alias: z.string().min(1).meta({ description: 'The alias now in force.' }) })
        .optional()
        .meta({
          description:
            'The alias change already saved, when the name or description could not be updated.',
        }),
    },
    legacyReason: null,
  }),
  BRAIN_NOT_DELETED: defineCause('BRAIN_NOT_DELETED', {
    status: 500,
    retryable: true,
    summary:
      'The local store could not be removed. Name the brain by its ID, not its alias, to delete it.',
    data: {
      folderMovedToTrash: z.boolean().meta({
        description: 'Whether the folder was moved to the Trash before deletion failed.',
      }),
    },
    legacyReason: null,
  }),
  BRAIN_NOT_STOPPED: defineCause('BRAIN_NOT_STOPPED', {
    status: 409,
    retryable: true,
    summary: 'The brain’s server did not stop, because an operation is keeping it open.',
    legacyReason: null,
  }),
  CLOUD_MOVE_INCOMPLETE: defineCause('CLOUD_MOVE_INCOMPLETE', {
    status: 409,
    retryable: false,
    summary:
      'The move to Cloud did not finish. Reconnect the original folder and reopen OpenKnowledge to recover the move.',
    legacyReason: null,
  }),
  CLOUD_MOVE_STATUS_UNKNOWN: defineCause('CLOUD_MOVE_STATUS_UNKNOWN', {
    status: 409,
    retryable: false,
    summary:
      'OpenKnowledge could not verify whether this brain moved to Cloud. Check the move before deleting the brain.',
    legacyReason: null,
  }),
  FOLDER_NOT_CONFIRMED: defineCause('FOLDER_NOT_CONFIRMED', {
    status: 409,
    retryable: false,
    summary:
      'OpenKnowledge could not verify the brain’s folder. Check the folder before deleting the brain.',
    legacyReason: null,
  }),
  TRASH_REFUSED: defineCause('TRASH_REFUSED', {
    status: 409,
    retryable: false,
    summary:
      'The Trash move failed or could not be confirmed. The local store remains. If the move timed out, check the folder and the Trash.',
    legacyReason: null,
  }),
  TRASH_UNAVAILABLE: defineCause('TRASH_UNAVAILABLE', {
    status: 409,
    retryable: false,
    summary:
      'This computer has no usable Trash. Delete without moving the folder, then remove it yourself.',
    legacyReason: null,
  }),
  START_AT_LOGIN_ICON_OFF: defineCause('START_AT_LOGIN_ICON_OFF', {
    status: 409,
    retryable: false,
    summary:
      'The icon is off, so it cannot start on its own at login. Turn on the icon before choosing to start only the icon at login.',
    legacyReason: 'icon_off',
  }),
  START_AT_LOGIN_SYSTEM_REFUSED: defineCause('START_AT_LOGIN_SYSTEM_REFUSED', {
    status: 409,
    retryable: false,
    summary:
      'The operating system did not apply the login change: it refused, its helper could not run, or the helper did not answer and a later read found no change.',
    legacyReason: 'system_refused',
  }),
} as const;

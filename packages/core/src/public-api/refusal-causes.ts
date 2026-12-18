import * as z from 'zod';
import { ACCOUNT_NAME_MAX_LENGTH } from '../account-name.ts';
import { InvitationIdSchema } from '../resource-ids.ts';
import { SETTINGS_UNREADABLE_REFUSAL } from '../settings/wire.ts';
import { BrainReferenceSchema } from './brain-reference.ts';
import { type ErrorName, PROBLEM_TYPE_PREFIX } from './errors/names.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import {
  type KnownRefusalReason,
  REASON,
  REASONS,
  type RefusalFactsOf,
  refusalFacts,
} from './reasons.ts';

type RetryableFor<Reason extends KnownRefusalReason> = RefusalFactsOf<Reason>['retryable'];

export function refusalRetryableSchema<const Reason extends KnownRefusalReason>(reason: Reason) {
  const retryable = refusalFacts(reason).retryable as RetryableFor<Reason>;
  return z.literal(retryable).meta({
    description: retryable
      ? 'You can retry the same request. Wait until `retryAt` or follow `Retry-After` if present.'
      : 'Retrying the same request will not resolve this error.',
  });
}

const REFUSAL_REASONS_LIST = z.array(z.string().min(1)).min(1);

const REASONS_LIST_MEANING =
  'Reasons the request failed, in priority order. The first matches `reason`. New values may appear.';

const SometimesListedReasonsSchema = REFUSAL_REASONS_LIST.optional().meta({
  description: `${REASONS_LIST_MEANING}`,
});

const AlwaysListedReasonsSchema = REFUSAL_REASONS_LIST.meta({
  description: `${REASONS_LIST_MEANING}`,
});

interface CauseText {
  readonly id: string;
  readonly description: string;
  readonly meaning: string;
}

function causeModel<
  const Reason extends KnownRefusalReason,
  const Details extends z.ZodRawShape,
  const Reasons extends z.ZodType,
  const Type extends z.ZodType = (typeof problemTypeField)['type'],
>(reason: Reason, text: CauseText, details: Details, reasons: Reasons, type?: Type) {
  return z
    .object({
      reason: z.literal(reason).meta({ description: text.meaning }),
      retryable: refusalRetryableSchema(reason),
    })
    .extend(details)
    .extend({ reasons, type: type ?? problemTypeField.type })
    .meta({ id: text.id, description: text.description });
}

function namedTypeRefusalCause<const Reason extends KnownRefusalReason>(
  reason: Reason,
  name: ErrorName,
  text: CauseText,
) {
  return causeModel(
    reason,
    text,
    {},
    SometimesListedReasonsSchema,
    z.literal(`${PROBLEM_TYPE_PREFIX}${name}`).meta({
      description: `Always \`${PROBLEM_TYPE_PREFIX}${name}\` for this refusal.`,
    }),
  );
}

function refusalCause<
  const Reason extends KnownRefusalReason,
  const Details extends z.ZodRawShape = Record<never, never>,
>(reason: Reason, text: CauseText, details: Details = {} as Details) {
  return causeModel(reason, text, details, SometimesListedReasonsSchema);
}

function listedRefusalCause<
  const Reason extends KnownRefusalReason,
  const Details extends z.ZodRawShape = Record<never, never>,
>(reason: Reason, text: CauseText, details: Details = {} as Details) {
  return causeModel(reason, text, details, AlwaysListedReasonsSchema);
}

export const BRAIN_ACCESS_BLOCKED_MEANING =
  'an earlier access update failed; if it persists, give support its `x-request-id`.';

export const BRAIN_ACCESS_BLOCKED_DETAILS = {
  brainId: z.string().min(1).optional().meta({
    description: 'ID of the affected brain, when available.',
  }),
};

const PlanLimitSchema = refusalCause(
  'plan_limit',
  {
    id: 'PlanLimit',
    description: 'The workspace reached a plan limit.',
    meaning: 'Reduce usage below the limit or ask a workspace Owner to upgrade the plan.',
  },
  {
    limit: z.string().meta({
      description:
        'Identifies the plan limit. For example, `brainCount` limits the number of brains in the workspace. Treat unknown values as plan limits.',
    }),
    maximum: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'Maximum allowed by the current plan.' }),
  },
);

const PermissionChangePendingSchema = z
  .object({
    reason: z.literal('membership_pending').meta({
      description: `\`membership_pending\`: ${REASONS.membership_pending.carriedBy.unavailable}`,
    }),
    retryable: refusalRetryableSchema('membership_pending'),
  })
  .meta({
    id: 'PermissionChangePending',
    description: 'A permission change is still in progress.',
  });

export const REFUSAL_CAUSES = {
  insufficient_role: listedRefusalCause('insufficient_role', {
    id: 'InsufficientRole',
    description: 'Your role does not allow this action.',
    meaning: 'Ask someone who manages access to change your role.',
  }),
  not_author: listedRefusalCause('not_author', {
    id: 'NotAuthor',
    description: 'You don’t own this message or thread.',
    meaning: REASONS.not_author.carriedBy.commentRefusal,
  }),
  browser_session_required: listedRefusalCause('browser_session_required', {
    id: 'BrowserSessionRequired',
    description: 'This action is only available in the web app.',
    meaning: 'Access tokens are not accepted.',
  }),
  company_domain_required: listedRefusalCause('company_domain_required', {
    id: 'CompanyDomainRequired',
    description: 'Your email domain is outside the workspace’s approved list.',
    meaning:
      'Members need an approved company email address to send invitations. Ask a workspace Owner or Admin to send the invitation.',
  }),
  team_workspace_required: refusalCause('team_workspace_required', {
    id: 'WorkspaceIsPersonal',
    description: 'This action requires a Team workspace.',
    meaning: 'A Personal workspace can have only one member. Use a Team workspace for this action.',
  }),
  workspace_read_only: refusalCause('workspace_read_only', {
    id: 'WorkspaceReadOnly',
    description: 'The workspace is read-only.',
    meaning:
      'The plan or trial ended. A workspace Owner can subscribe in **Billing** to restore write access.',
  }),
  brain_setting_up: refusalCause('brain_setting_up', {
    id: 'BrainSettingUp',
    description: 'The brain is still being set up.',
    meaning: 'Retry when setup finishes.',
  }),
  last_owner: refusalCause('last_owner', {
    id: 'LastOwner',
    description: 'A workspace or brain must have at least one Owner.',
    meaning: 'Assign another Owner before removing or changing the last Owner’s role.',
  }),
  self: listedRefusalCause('self', {
    id: 'Self',
    description: 'You cannot remove yourself with this operation.',
    meaning: 'Use `workspaces_leave` to leave the workspace.',
  }),
  member_removed: listedRefusalCause('member_removed', {
    id: 'MemberRemoved',
    description: 'This person is no longer a workspace member.',
    meaning: 'Invite them back to the workspace before assigning a role.',
  }),
  membership_pending: PermissionChangePendingSchema,
  plan_limit: PlanLimitSchema,
  busy: refusalCause('busy', {
    id: 'Busy',
    description: 'Another change is in progress.',
    meaning: 'Wait for the current change to finish, then retry.',
  }),
  last_brain_owner: refusalCause(
    'last_brain_owner',
    {
      id: 'LastBrainOwner',
      description: 'You’re the only Owner of one or more brains.',
      meaning: 'Assign another Owner to each brain in `brains` or delete it before continuing.',
    },
    {
      brains: z
        .array(BrainReferenceSchema)
        .min(1)
        .meta({ description: 'Brains where you’re the only Owner.' }),
    },
  ),
  sole_brain_owner: listedRefusalCause(
    'sole_brain_owner',
    {
      id: 'SoleBrainOwner',
      description: 'Only a workspace Owner can take over these brains.',
      meaning:
        'This person is the sole Owner of one or more brains. Ask a workspace Owner to take ownership.',
    },
    {
      brainCount: z.number().int().positive().meta({
        description: 'Number of brains where this person is the only Owner.',
      }),
    },
  ),
  members_ineligible: refusalCause(
    'members_ineligible',
    {
      id: 'MembersIneligible',
      description: 'Only active workspace members can receive access.',
      meaning:
        'Remove the users in `userIds` from the request or make them active workspace members. No permissions changed.',
    },
    {
      userIds: z.array(z.string().min(1)).min(1).meta({
        description: 'IDs of users who are not active workspace members.',
      }),
    },
  ),
  already_invited: refusalCause(
    'already_invited',
    {
      id: 'AlreadyInvited',
      description: 'An invitation is already pending.',
      meaning:
        'This address has a pending invitation to the workspace. No new invitation was sent.',
    },
    {
      invitationId: InvitationIdSchema.optional().meta({
        description:
          'ID of the invitation you can resend. Only users who can manage members receive it.',
      }),
    },
  ),
  recipient_is_member: refusalCause('recipient_is_member', {
    id: 'RecipientIsMember',
    description: 'The recipient is already a workspace member.',
    meaning: 'This email belongs to an active member. No invitation was sent.',
  }),
  recipient_is_guest: refusalCause(
    'recipient_is_guest',
    {
      id: 'RecipientIsGuest',
      description: 'The recipient is already a Guest of this brain.',
      meaning:
        'This email belongs to a Guest who accepted a document invitation in this brain. Pass `userId` to `brains_documents_access_add` to share the document directly. No invitation was sent.',
    },
    {
      userId: z.string().min(1).meta({
        description: 'Guest’s user ID for `brains_documents_access_add`.',
      }),
    },
  ),
  invitation_required: refusalCause(
    'invitation_required',
    {
      id: 'InvitationRequired',
      description: 'Some people need an email invitation first.',
      meaning:
        'The users in `userIds` are neither active workspace members nor Guests who accepted a document invitation in this brain at their current verified address. Invite each by email with `workspaces_invitations_create` (`kind: document`). No access changed.',
    },
    {
      userIds: z.array(z.string().min(1)).min(1).meta({
        description: 'IDs of users who need an email invitation before you can share with them.',
      }),
    },
  ),
  invitation_limit: refusalCause(
    'invitation_limit',
    {
      id: 'InvitationLimit',
      description: 'You reached an invitation limit.',
      meaning: 'Check `limit` and wait until `retryAt` before sending another invitation.',
    },
    {
      limit: z.string().meta({
        description: 'Identifies the limit. Treat unknown values as invitation limits.',
      }),
      maximum: z.number().int().meta({ description: 'Maximum number of invitations allowed.' }),
      retryAt: z.iso.datetime().meta({ description: 'Earliest time to retry.' }),
    },
  ),
  idempotency_conflict: refusalCause('idempotency_conflict', {
    id: 'IdempotencyConflict',
    description: 'This idempotency key belongs to a different request.',
    meaning: 'Use a new `idempotencyKey` when you change the request.',
  }),
  publish_in_progress: refusalCause('publish_in_progress', {
    id: 'PublishInProgress',
    description: 'A publish is in progress for this brain.',
    meaning: 'Wait for the current publish to finish before trying again.',
  }),
  card_refused: refusalCause('card_refused', {
    id: 'PublishCardRefused',
    description: 'The page preview card is invalid.',
    meaning: 'Send a 1200 × 630 PNG of at most 1 MiB or omit `card`.',
  }),
  invitation_unusable: refusalCause('invitation_unusable', {
    id: 'InvitationUnusable',
    description: 'This invitation is no longer valid.',
    meaning:
      'The invitation expired, was canceled or already received a response. The sender may also have lost permission to invite people. Ask for a new invitation.',
  }),
  invitation_answered: refusalCause('invitation_answered', {
    id: 'InvitationAnswered',
    description: 'The recipient already responded to this invitation.',
    meaning: 'You cannot cancel an invitation after the recipient accepts or declines it.',
  }),
  alias_taken: refusalCause('alias_taken', {
    id: 'BrainAliasTaken',
    description: 'This brain alias is already in use.',
    meaning: 'Choose another alias. On this computer, local aliases are case-insensitive.',
  }),
  seat_payment_failed: refusalCause('seat_payment_failed', {
    id: 'SeatPaymentFailed',
    description: 'Payment for your seat failed.',
    meaning:
      'Stripe could not charge the workspace for your seat. Your invitation remains valid. Try joining again after a workspace Owner updates the payment method.',
  }),
  seat_billing_blocked: refusalCause('seat_billing_blocked', {
    id: 'SeatBillingBlocked',
    description: 'A billing issue prevented you from joining.',
    meaning:
      'Ask a workspace Owner to contact support@openknowledge.com. Your invitation remains valid while the billing issue is open.',
  }),
  no_free_plan: listedRefusalCause('no_free_plan', {
    id: 'NoFreePlan',
    description: 'This workspace has no free plan.',
    meaning: 'A free plan is required to end a trial early or resume it.',
  }),
  paid_subscription: listedRefusalCause('paid_subscription', {
    id: 'PaidSubscription',
    description: 'A paid subscription determines the workspace plan.',
    meaning: 'You cannot change a trial while the workspace has a paid subscription.',
  }),
  already_subscribed: listedRefusalCause(REASON.already_subscribed, {
    id: 'AlreadySubscribed',
    description: 'The workspace already has a subscription.',
    meaning:
      'A workspace Owner can manage the existing subscription in the Stripe customer portal, even if it no longer provides access to a plan.',
  }),
  interval_not_offered: listedRefusalCause(REASON.interval_not_offered, {
    id: 'IntervalNotOffered',
    description: 'The requested billing interval is unavailable.',
    meaning:
      'Choose an `interval` listed in `prices`. For example, a plan with only a `month` price cannot be billed by `year`.',
  }),
  not_switchable: listedRefusalCause(REASON.not_switchable, {
    id: 'NotSwitchable',
    description: 'The subscription cannot switch billing periods right now.',
    meaning:
      'Check that the subscription is active or on trial and uses a different billing period. You cannot switch if a change is pending, payment is overdue or the subscription is ending.',
  }),
  switch_after_trial: listedRefusalCause(
    REASON.switch_after_trial,
    {
      id: 'SwitchAfterTrial',
      description: 'The workspace must finish its trial before switching to annual billing.',
      meaning: 'Wait until `retryAt` before requesting the switch again.',
    },
    {
      retryAt: z.iso.datetime().meta({ description: 'When the workspace trial ends.' }),
    },
  ),
  trial_ended: listedRefusalCause('trial_ended', {
    id: 'TrialEnded',
    description: 'The workspace has no current trial.',
    meaning: 'The trial expired or the workspace never had one.',
  }),
  administrator_required: refusalCause('administrator_required', {
    id: 'AdministratorRequired',
    description: 'A workspace Admin or support needs to resolve the issue.',
    meaning:
      'Ask an Admin to check membership and sharing limits. If workspace membership and permissions disagree, contact support@openknowledge.com. Retry the invitation once the issue is resolved.',
  }),
  git_operation_in_progress: refusalCause('git_operation_in_progress', {
    id: 'GitOperationInProgress',
    description: 'Git is updating the folder or its branch has changed.',
    meaning: REASONS.git_operation_in_progress.carriedBy.brainSetting,
  }),
  settings_unreadable: refusalCause('settings_unreadable', {
    id: 'SettingsUnreadable',
    description: 'OpenKnowledge could not read the saved settings.',
    meaning: SETTINGS_UNREADABLE_REFUSAL.description,
  }),
  icon_off: refusalCause('icon_off', {
    id: 'StartAtLoginIconOff',
    description: 'The icon is off, so it cannot start on its own at login.',
    meaning: 'Turn on the icon before choosing to start only the icon at login.',
  }),
  system_refused: refusalCause('system_refused', {
    id: 'StartAtLoginSystemRefused',
    description: 'The operating system did not apply the requested login change.',
    meaning:
      'The system refused the change, the program that makes it could not run, or that program did not answer and a read after it found the change not made.',
  }),
  account_active: refusalCause('account_active', {
    id: 'AccountActive',
    description: 'This account is already active.',
    meaning: 'Only deactivated accounts can be reactivated.',
  }),
  session_before_deactivation: refusalCause('session_before_deactivation', {
    id: 'SessionBeforeDeactivation',
    description: 'You signed in before the account was deactivated.',
    meaning: 'Sign out of the web app, sign back in and try again.',
  }),
  brain_access_blocked: refusalCause(
    REASON.brain_access_blocked,
    {
      id: 'BrainAccessBlocked',
      description: 'An earlier access update failed.',
      meaning: `Access cannot change because ${BRAIN_ACCESS_BLOCKED_MEANING}`,
    },
    BRAIN_ACCESS_BLOCKED_DETAILS,
  ),
  workspace_membership_limit: refusalCause('workspace_membership_limit', {
    id: 'WorkspaceMembershipLimit',
    description: 'You reached the workspace membership limit.',
    meaning:
      'Leave a workspace before joining another. Workspace Admins cannot raise this account limit.',
  }),
  personal_workspace_limit: refusalCause('personal_workspace_limit', {
    id: 'PersonalWorkspaceLimit',
    description: 'You already have a Personal workspace.',
    meaning: 'Each account can have one Personal workspace.',
  }),
  account_limit: refusalCause(
    'account_limit',
    {
      id: 'AccountLimit',
      description: 'You reached an account limit.',
      meaning:
        'Delete an item before adding another. Check `limit` for the resource and `maximum` for the allowed count.',
    },
    {
      limit: z.string().meta({
        description:
          'Identifies the account limit, such as `themes`. Treat unknown values as account limits.',
      }),
      maximum: z
        .number()
        .int()
        .meta({ description: 'Maximum number of items the account can store.' }),
    },
  ),
  name_too_long: refusalCause('name_too_long', {
    id: 'NameTooLong',
    description: 'The name exceeds the character limit.',
    meaning: `The trimmed name is longer than ${ACCOUNT_NAME_MAX_LENGTH} characters and is not your sign-in name. Choose a shorter name.`,
  }),
  unsupported_sort: refusalCause(
    'unsupported_sort',
    {
      id: 'UnsupportedSort',
      description:
        'Why the list was refused: `sortBy` or `sortOrder` holds a value this list does not sort by.',
      meaning:
        'The list cannot sort that way; `field` names the parameter and `allowed` the values it takes. Send one of them.',
    },
    {
      field: z.enum(['sortBy', 'sortOrder']).meta({
        description: 'The sort parameter that was refused.',
      }),
      allowed: z.array(z.string()).min(1).meta({
        description: 'The values the refused parameter takes on this list.',
      }),
    },
  ),
  cursor_mismatch: namedTypeRefusalCause('cursor_mismatch', 'cursor-mismatch', {
    id: 'CursorMismatch',
    description:
      'Why the list was refused: its `cursor` was issued for other filters, sorting, grouping or scope than the request sends.',
    meaning:
      'The cursor was issued for other filters, sorting, grouping or scope. Send it with the same filters, sort, grouping and scope as the request that issued it, or start again from the first page without `cursor`.',
  }),
} as const satisfies { readonly [Reason in KnownRefusalReason]: z.ZodObject };

export type RefusalCauses = typeof REFUSAL_CAUSES;

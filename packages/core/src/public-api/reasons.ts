import {
  BILLING_NOT_CONFIGURED_REASON,
  BRAIN_ACCESS_BLOCKED_REASON,
} from '../public-api-values.ts';

export type ReasonCarrier =
  | 'brain'
  | 'brainSetting'
  | 'deviceSetting'
  | 'localAccountSetting'
  | 'document'
  | 'brainRefusal'
  | 'workspace'
  | 'workspaceMember'
  | 'brainMember'
  | 'unavailable'
  | 'commentRefusal'
  | 'credentialRefusal'
  | 'storageRefusal';

export type RefusalDetailName =
  | 'brains'
  | 'brainCount'
  | 'userIds'
  | 'userId'
  | 'invitationId'
  | 'limit'
  | 'maximum'
  | 'retryAt'
  | 'brainId'
  | 'field'
  | 'allowed';

interface RefusalFacts {
  readonly details: readonly RefusalDetailName[];
  readonly retryable: boolean;
}

interface ReasonEntry {
  readonly carriedBy: { readonly [Carrier in ReasonCarrier]?: string };
  readonly refusal?: RefusalFacts;
}

const BRAIN_ROLE_LACKS_IT = 'ask a brain owner.';
const WORKSPACE_READ_ONLY_UNTIL_SUBSCRIBED = 'until an owner subscribes.';
const DOCUMENT_SHARE_VIEW_ONLY = 'a document share allows viewing only.';
const BRAIN_STILL_SETTING_UP = 'retry when ready.';

const BRAIN_STILL_REOPENING = 'wait.';

const BRAIN_CREATION_FAILED = 'create it again with a new `idempotencyKey`.';

const lasting = { details: [], retryable: false } as const satisfies RefusalFacts;
const retryable = { details: [], retryable: true } as const satisfies RefusalFacts;

export const REASONS = {
  insufficient_role: {
    carriedBy: {
      brain: BRAIN_ROLE_LACKS_IT,
      brainSetting: BRAIN_ROLE_LACKS_IT,
      document: BRAIN_ROLE_LACKS_IT,
      brainRefusal: BRAIN_ROLE_LACKS_IT,
      workspace: 'ask an owner.',
      workspaceMember: 'your role cannot do this to them.',
      brainMember: 'your role does not allow it.',
    },
    refusal: lasting,
  },
  not_author: {
    carriedBy: {
      commentRefusal:
        'only the message’s or thread’s author, or their agent, can change or delete it.',
    },
    refusal: lasting,
  },
  browser_session_required: {
    carriedBy: {
      credentialRefusal: 'use the web app; access tokens are refused, even with `manageBilling`.',
    },
    refusal: lasting,
  },
  document_share_only: {
    carriedBy: { document: DOCUMENT_SHARE_VIEW_ONLY, brainRefusal: DOCUMENT_SHARE_VIEW_ONLY },
  },
  company_domain_required: {
    carriedBy: {
      workspace: 'unapproved email domain.',
    },
    refusal: lasting,
  },
  team_workspace_required: {
    carriedBy: {
      workspace: 'use a team workspace.',
    },
    refusal: lasting,
  },
  [BILLING_NOT_CONFIGURED_REASON]: {
    carriedBy: {
      workspace: 'no billing.',
    },
  },
  workspace_read_only: {
    carriedBy: {
      brain: WORKSPACE_READ_ONLY_UNTIL_SUBSCRIBED,
      brainSetting: WORKSPACE_READ_ONLY_UNTIL_SUBSCRIBED,
      document: WORKSPACE_READ_ONLY_UNTIL_SUBSCRIBED,
      brainRefusal: WORKSPACE_READ_ONLY_UNTIL_SUBSCRIBED,
      workspace: WORKSPACE_READ_ONLY_UNTIL_SUBSCRIBED,
    },
    refusal: lasting,
  },
  storage_limit_reached: {
    carriedBy: {
      brain: 'delete content or upgrade.',
      storageRefusal: 'over a plan limit; delete content or upgrade.',
    },
  },
  storage_full: {
    carriedBy: {
      storageRefusal: 'empty the trash or delete content on Cloud; free disk space locally.',
    },
  },
  storage_quota_exceeded: {
    carriedBy: {
      storageRefusal:
        'the upload, with assets, unfinished uploads and trash, would pass the asset limit.',
    },
  },
  brain_setting_up: {
    carriedBy: { brain: BRAIN_STILL_SETTING_UP, brainRefusal: BRAIN_STILL_SETTING_UP },
    refusal: retryable,
  },
  brain_reopening: {
    carriedBy: { brain: BRAIN_STILL_REOPENING },
  },
  brain_creation_failed: {
    carriedBy: { brain: BRAIN_CREATION_FAILED },
  },
  last_owner: {
    carriedBy: {
      workspaceMember: 'make someone else an Owner first.',
      brainMember: 'make someone else an Owner first.',
    },
    refusal: lasting,
  },
  no_named_role: {
    carriedBy: {
      brainMember: 'inherited workspace access, not a brain role to change or remove.',
    },
  },
  self: {
    carriedBy: {
      workspaceMember: 'use `workspaces_leave` instead.',
    },
    refusal: lasting,
  },
  member_removed: {
    carriedBy: {
      workspaceMember: 'invite them again.',
    },
    refusal: lasting,
  },
  membership_pending: {
    carriedBy: {
      workspace: 'retry shortly.',
      workspaceMember: 'read again shortly.',
      unavailable:
        'a permission change the request depends on was still being applied after the request waited for it; retry after `Retry-After`.',
    },
    refusal: retryable,
  },
  plan_limit: {
    carriedBy: {
      workspace: 'upgrade or delete brains.',
    },
    refusal: { details: ['limit', 'maximum'], retryable: false },
  },
  busy: { carriedBy: {}, refusal: retryable },
  last_brain_owner: { carriedBy: {}, refusal: { details: ['brains'], retryable: false } },
  sole_brain_owner: { carriedBy: {}, refusal: { details: ['brainCount'], retryable: false } },
  members_ineligible: { carriedBy: {}, refusal: { details: ['userIds'], retryable: false } },
  already_invited: { carriedBy: {}, refusal: { details: ['invitationId'], retryable: false } },
  recipient_is_member: { carriedBy: {}, refusal: lasting },
  recipient_is_guest: { carriedBy: {}, refusal: { details: ['userId'], retryable: false } },
  invitation_required: { carriedBy: {}, refusal: { details: ['userIds'], retryable: false } },
  invitation_limit: {
    carriedBy: {},
    refusal: { details: ['limit', 'maximum', 'retryAt'], retryable: true },
  },
  idempotency_conflict: { carriedBy: {}, refusal: lasting },
  publish_in_progress: { carriedBy: {}, refusal: retryable },
  card_refused: { carriedBy: {}, refusal: lasting },
  invitation_unusable: { carriedBy: {}, refusal: lasting },
  invitation_answered: { carriedBy: {}, refusal: lasting },
  alias_taken: { carriedBy: {}, refusal: lasting },
  seat_payment_failed: { carriedBy: {}, refusal: lasting },
  seat_billing_blocked: { carriedBy: {}, refusal: lasting },
  no_free_plan: { carriedBy: {}, refusal: lasting },
  paid_subscription: { carriedBy: {}, refusal: lasting },
  already_subscribed: { carriedBy: {}, refusal: lasting },
  interval_not_offered: { carriedBy: {}, refusal: lasting },
  not_switchable: { carriedBy: {}, refusal: lasting },
  switch_after_trial: { carriedBy: {}, refusal: { details: ['retryAt'], retryable: true } },
  trial_ended: { carriedBy: {}, refusal: lasting },
  administrator_required: { carriedBy: {}, refusal: lasting },
  git_operation_in_progress: {
    carriedBy: { brainSetting: 'finish the Git operation or align branches.' },
    refusal: lasting,
  },
  cloud_unreachable: {
    carriedBy: {
      localAccountSetting:
        'this computer is showing a saved copy it could not refresh or confirm; a change checks the connection itself.',
    },
  },
  settings_unreadable: {
    carriedBy: {
      brainSetting: 'see `problem` or `unreadable`.',
      deviceSetting: 'see `problem` or `unreadable`.',
      localAccountSetting: 'see `problem` or `unreadable`.',
    },
    refusal: lasting,
  },
  icon_off: { carriedBy: {}, refusal: lasting },
  system_refused: { carriedBy: {}, refusal: lasting },
  account_active: { carriedBy: {}, refusal: lasting },
  session_before_deactivation: { carriedBy: {}, refusal: lasting },
  [BRAIN_ACCESS_BLOCKED_REASON]: {
    carriedBy: {},
    refusal: { details: ['brainId'], retryable: false },
  },
  workspace_membership_limit: { carriedBy: {}, refusal: lasting },
  personal_workspace_limit: { carriedBy: {}, refusal: lasting },
  account_limit: { carriedBy: {}, refusal: { details: ['limit', 'maximum'], retryable: false } },
  name_too_long: { carriedBy: {}, refusal: lasting },
  unsupported_sort: {
    carriedBy: {},
    refusal: { details: ['field', 'allowed'], retryable: false },
  },
  cursor_mismatch: { carriedBy: {}, refusal: lasting },
} as const satisfies Record<string, ReasonEntry>;

type ReasonTable = typeof REASONS;

export type KnownReason = keyof ReasonTable;

export const KNOWN_REASONS = Object.keys(REASONS) as readonly KnownReason[];

export const REASON = Object.fromEntries(KNOWN_REASONS.map((reason) => [reason, reason])) as {
  readonly [Reason in keyof ReasonTable]: Reason;
};

export type ReasonOf<Carrier extends ReasonCarrier> = {
  [Reason in KnownReason]: [Carrier] extends [keyof ReasonTable[Reason]['carriedBy']]
    ? Reason
    : never;
}[KnownReason];

type CapabilityCarrier = Exclude<
  ReasonCarrier,
  'unavailable' | 'commentRefusal' | 'credentialRefusal' | 'storageRefusal'
>;

export type CapabilityReason = {
  [Carrier in CapabilityCarrier]: ReasonOf<Carrier>;
}[CapabilityCarrier];

export type KnownRefusalReason = {
  [Reason in KnownReason]: ReasonTable[Reason] extends { readonly refusal: RefusalFacts }
    ? Reason
    : never;
}[KnownReason];

export type RefusalFactsOf<Reason extends KnownRefusalReason> = ReasonTable[Reason] extends {
  readonly refusal: infer Facts extends RefusalFacts;
}
  ? Facts
  : never;

function carries<Carrier extends ReasonCarrier>(
  reason: KnownReason,
  carrier: Carrier,
): reason is ReasonOf<Carrier> {
  return Object.hasOwn(REASONS[reason].carriedBy, carrier);
}

function isRefusalReason(reason: KnownReason): reason is KnownRefusalReason {
  return Object.hasOwn(REASONS[reason], 'refusal');
}

export const KNOWN_REFUSAL_REASONS: readonly KnownRefusalReason[] =
  KNOWN_REASONS.filter(isRefusalReason);

const REFUSAL_FACTS = Object.fromEntries(
  KNOWN_REFUSAL_REASONS.map((reason) => [reason, REASONS[reason].refusal]),
) as { readonly [Reason in KnownRefusalReason]: RefusalFactsOf<Reason> };

export function refusalFacts<Reason extends KnownRefusalReason>(
  reason: Reason,
): RefusalFactsOf<Reason> {
  return REFUSAL_FACTS[reason];
}

export function reasonsCarriedBy<Carrier extends ReasonCarrier>(
  carrier: Carrier,
): readonly ReasonOf<Carrier>[] {
  return KNOWN_REASONS.filter((reason) => carries(reason, carrier));
}

export function reasonMeanings<Carrier extends ReasonCarrier>(
  carrier: Carrier,
): Readonly<Record<ReasonOf<Carrier>, string>> {
  return Object.fromEntries(
    reasonsCarriedBy(carrier).map((reason) => [
      reason,
      (REASONS[reason].carriedBy as { readonly [C in ReasonCarrier]?: string })[carrier],
    ]),
  ) as Record<ReasonOf<Carrier>, string>;
}

export function inReasonOrder<Reason extends KnownReason>(blocking: ReadonlySet<Reason>): Reason[] {
  return KNOWN_REASONS.filter((reason): reason is Reason => blocking.has(reason as Reason));
}

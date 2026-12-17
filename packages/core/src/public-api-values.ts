export const BRAIN_STATUSES = ['pending', 'ready', 'suspended', 'deleted'] as const;

export const BRAIN_ACCESS_BLOCKED_REASON = 'brain_access_blocked';

export const USAGE_UNITS = ['bytes', 'count'] as const;

export const OPERATION_STATUSES = ['pending', 'running', 'succeeded', 'failed'] as const;

export const BRAIN_SPACE_STATES = ['ok', 'near_full', 'full'] as const;

export const SITE_PAGE_STATUSES = [
  'publishing',
  'published',
  'failed',
  'unpublished',
  'taken_down',
] as const;

export const SITE_SNAPSHOT_STATES = [
  'queued',
  'building',
  'ready',
  'live',
  'retained',
  'failed',
  'cancelled',
  'deleted',
] as const;

export const SITE_SNAPSHOT_STATUSES = [
  'queued',
  'building',
  'ready',
  'retained',
  'failed',
  'cancelled',
] as const;

export const SITE_BUILD_ERROR_CODES = [
  'document_unavailable',
  'file_unavailable',
  'page_refused',
  'publish_unavailable',
  'build_failed',
] as const;

export type SiteBuildErrorCode = (typeof SITE_BUILD_ERROR_CODES)[number];

export const PUBLISH_DIAGRAM_MAX_CHARS = 2_097_152;

export const PUBLISH_DIAGRAMS_MAX = 64;

export const PUBLISH_CARD_BASE64_MAX_CHARS = 1_400_000;
export const SITE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][\w.:-]{0,199}$/;

export const MEMBER_ROLES = ['admin', 'member'] as const;

export const WORKSPACE_ROLES = ['owner', 'admin', 'member'] as const;

export const LAUNCH_TRIAL_ENDS_AT = '2027-02-01T12:00:00.000Z';

export const WORKSPACE_KINDS = ['personal', 'team'] as const;

export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export function knownWorkspaceKind(kind: string): WorkspaceKind | undefined {
  return WORKSPACE_KINDS.find((known) => known === kind);
}

export const PLAN_PRICE_INTERVALS = ['month', 'year'] as const;

export type PlanPriceInterval = (typeof PLAN_PRICE_INTERVALS)[number];

export function knownPlanPriceInterval(interval: string): PlanPriceInterval | undefined {
  return PLAN_PRICE_INTERVALS.find((known) => known === interval);
}

export const SHORTEST_CHECKOUT_TRIAL_MS = 48 * 60 * 60 * 1000;

export function checkoutKeepsTrial(trialEndsAt: Date, now: number): boolean {
  return trialEndsAt.getTime() - now >= SHORTEST_CHECKOUT_TRIAL_MS;
}

export const MEMBERSHIP_STATES = ['applied', 'pending'] as const;

export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

export const BILLING_UPDATING_RETRY_SECONDS = 30;

export const SEAT_BILLING_RETRY_SECONDS = 5;

export const BILLING_NOT_CONFIGURED_REASON = 'billing_not_configured';

export const NO_BILLING_ACCOUNT_REASON = 'no_billing_account';

export const STRIPE_SUBSCRIPTION_STATUSES = [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
] as const;

export type KnownStripeSubscriptionStatus = (typeof STRIPE_SUBSCRIPTION_STATUSES)[number];

export type StripeSubscriptionStatus = KnownStripeSubscriptionStatus | (string & {});

const PLAN_GRANTING_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set([
  'trialing',
  'active',
  'past_due',
] satisfies KnownStripeSubscriptionStatus[]);

const ENDED_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set([
  'canceled',
  'incomplete_expired',
] satisfies KnownStripeSubscriptionStatus[]);

export function subscriptionGrantsPlan(status: StripeSubscriptionStatus | null): boolean {
  return status !== null && PLAN_GRANTING_SUBSCRIPTION_STATUSES.has(status);
}

export function subscriptionEnded(status: StripeSubscriptionStatus | null): boolean {
  return status !== null && ENDED_SUBSCRIPTION_STATUSES.has(status);
}

export interface WorkspaceBillingState {
  readonly status: StripeSubscriptionStatus | null;
  readonly inTrial: boolean;
}

export const PUBLIC_BILLING_STATUSES = ['trialing', 'active', 'past_due'] as const;

export type PublicBillingStatus = (typeof PUBLIC_BILLING_STATUSES)[number];

export const PUBLIC_TRIAL_STATUSES = ['active', 'ended_early'] as const;

export type PublicTrialStatus = (typeof PUBLIC_TRIAL_STATUSES)[number];

export function publicBilling({
  billing,
}: {
  readonly billing: WorkspaceBillingState | null;
}): { readonly status: PublicBillingStatus } | null {
  if (billing === null || !subscriptionGrantsPlan(billing.status)) return null;
  if (billing.status === 'past_due') return { status: 'past_due' };
  return { status: billing.inTrial ? 'trialing' : 'active' };
}

export const INVITATIONS_PER_INVITER_PER_DAY = 100;

export const INVITATION_LIFETIME_DAYS = 30;

export const INVITATION_BRAINS_MAX = 50;

export const INVITATION_EMAIL_DELIVERIES = ['sent', 'failed', 'off'] as const;

export type InvitationEmailDelivery = (typeof INVITATION_EMAIL_DELIVERIES)[number];

export const INVITATIONS_PER_WORKSPACE_PER_DAY = 100;

export const INVITATIONS_PER_EMAIL_PER_DAY = 10;

export const INVITATION_RESENDS_PER_EMAIL_PER_HOUR = 10;

export const INVITATION_RESENDS_PER_INVITER_PER_HOUR = 100;

export const FILE_INVITATION_GUEST_LOOKUPS_PER_INVITER_PER_HOUR = 100;

export const OAUTH_CLIENT_REGISTRATIONS_PER_MINUTE = 5;

export const LOCAL_BRAIN_ALIAS = 'local';

export const BRAIN_SEARCH_QUERY_MAX_LENGTH = 200;

export const WORKSPACE_DELETION_BRAIN_LIMIT = 32;

export const WORKSPACE_DELETION_LIMIT_REASON = 'workspace_deletion_limit';

export const SKILL_REGISTRY_CREDITS_PER_MINUTE = 60;

export const SKILL_REGISTRY_WINDOW_SECONDS = 60;

export const SKILL_REGISTRY_READ_COST = 1;

export const SKILL_REGISTRY_PREVIEW_COST = 10;

export const BUG_REPORTS_PER_WINDOW = 10;

export const BUG_REPORT_WINDOW_SECONDS = 60 * 60;

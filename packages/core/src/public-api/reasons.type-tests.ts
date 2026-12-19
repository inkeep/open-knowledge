import {
  type BrainCapability,
  type DocumentCapability,
  storageRefusalData,
} from './capabilities.ts';
import type {
  CapabilityReason,
  KnownReason,
  KnownRefusalReason,
  ReasonOf,
  RefusalFactsOf,
} from './reasons.ts';
import { type KnownRefusal, refusalData } from './refusal-reasons.ts';
import type {
  KnownWorkspaceCapabilityReason,
  WorkspaceActionRefusedForRoleAlone,
} from './workspace-capabilities.ts';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const _listed = 'membership_pending' satisfies KnownReason;
void _listed;

// @ts-expect-error -- a reason that is not in the one list is refused.
const _unlisted = 'not_a_reason' satisfies KnownReason;
void _unlisted;

const _documentReason = 'document_share_only' satisfies ReasonOf<'document'>;
void _documentReason;

// @ts-expect-error -- a reason the list does not give a resource kind is refused for it.
const _wrongCarrier = 'storage_limit_reached' satisfies ReasonOf<'document'>;
void _wrongCarrier;

const _brainCapability: BrainCapability = {
  action: 'edit',
  allowed: false,
  // @ts-expect-error -- a brain capability carries only reasons the list gives brains.
  reasons: ['document_share_only'],
};
void _brainCapability;

const _documentCapability: DocumentCapability = {
  action: 'share',
  allowed: false,
  // @ts-expect-error -- a reason outside the list cannot reach a capability.
  reasons: ['not_a_reason'],
};
void _documentCapability;

// @ts-expect-error -- refusal data is built only from reasons the list marks as refusals.
void refusalData({ reason: 'storage_limit_reached' });

void refusalData({ reason: 'membership_pending' });

export type RefusalSchemaCoversTheList = Expect<Equal<KnownRefusal['reason'], KnownRefusalReason>>;

type DecodedDetailsOf<Reason extends KnownRefusalReason> = Exclude<
  keyof Extract<KnownRefusal, { readonly reason: Reason }>,
  'reason'
>;

type DetailsAgree = {
  [Reason in KnownRefusalReason]: Equal<
    DecodedDetailsOf<Reason>,
    RefusalFactsOf<Reason>['details'][number]
  >;
}[KnownRefusalReason];

export type RefusalSchemaDetailsMatchTheList = Expect<Equal<DetailsAgree, true>>;

export type CapabilityReasonsLeaveOutTheUnavailableKind = Expect<
  Equal<
    CapabilityReason,
    | ReasonOf<'brain'>
    | ReasonOf<'brainSetting'>
    | ReasonOf<'deviceSetting'>
    | ReasonOf<'localAccountSetting'>
    | ReasonOf<'document'>
    | ReasonOf<'brainRefusal'>
    | ReasonOf<'workspace'>
    | ReasonOf<'workspaceMember'>
    | ReasonOf<'brainMember'>
  >
>;

export type DeviceSettingReasons = Expect<Equal<ReasonOf<'deviceSetting'>, 'settings_unreadable'>>;
export type LocalAccountSettingReasons = Expect<
  Equal<ReasonOf<'localAccountSetting'>, 'cloud_unreachable' | 'settings_unreadable'>
>;
export type CloudUnreachableIsNotARefusal = Expect<
  Equal<Extract<KnownRefusalReason, 'cloud_unreachable'>, never>
>;

export type UnavailableCarriesOnlyThePendingChange = Expect<
  Equal<ReasonOf<'unavailable'>, 'membership_pending'>
>;

export type CommentRefusalsCarryOnlyTheAuthorRule = Expect<
  Equal<ReasonOf<'commentRefusal'>, 'not_author'>
>;

// @ts-expect-error -- the author rule depends on each message, so no capability gives it.
const _authorRuleAsCapability = 'not_author' satisfies CapabilityReason;
void _authorRuleAsCapability;

void refusalData({ reason: 'not_author' });

export type CredentialRefusalsCarryOnlyTheBrowserSessionRule = Expect<
  Equal<ReasonOf<'credentialRefusal'>, 'browser_session_required'>
>;

// @ts-expect-error -- the browser session rule depends on the credential, so no capability gives it.
const _browserSessionAsCapability = 'browser_session_required' satisfies CapabilityReason;
void _browserSessionAsCapability;

void refusalData({ reason: 'browser_session_required' });

export type StorageRefusalsCarryTheThreeStorageCauses = Expect<
  Equal<
    ReasonOf<'storageRefusal'>,
    'storage_limit_reached' | 'storage_full' | 'storage_quota_exceeded'
  >
>;

// @ts-expect-error -- a full brain is not a capability reason; only the brain's usage read reports it.
const _brainFullAsCapability = 'storage_full' satisfies CapabilityReason;
void _brainFullAsCapability;

// @ts-expect-error -- an upload over the brain quota depends on its size, so no capability gives it.
const _quotaAsCapability = 'storage_quota_exceeded' satisfies CapabilityReason;
void _quotaAsCapability;

// @ts-expect-error -- storage refusal data is built only from the storage causes.
void storageRefusalData('insufficient_role');

void refusalData({ reason: 'insufficient_role' });

const _bothMemberKinds = 'last_owner' satisfies ReasonOf<'workspaceMember' | 'brainMember'>;
void _bothMemberKinds;

// @ts-expect-error -- a reason only one of the named kinds carries is refused for both.
const _oneMemberKind = 'self' satisfies ReasonOf<'workspaceMember' | 'brainMember'>;
void _oneMemberKind;

export type OnlyBrainCreationAddsReasonsToARoleRefusal = Expect<
  Equal<
    WorkspaceActionRefusedForRoleAlone,
    | 'inviteMembers'
    | 'manageBilling'
    | 'update'
    | 'delete'
    | 'manageMembers'
    | 'manageCompanyDomains'
    | 'viewAdmin'
  >
>;

export type WorkspaceReasonsComeFromTheList = Expect<
  Equal<KnownWorkspaceCapabilityReason, ReasonOf<'workspace'>>
>;

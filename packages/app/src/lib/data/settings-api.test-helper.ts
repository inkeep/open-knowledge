import { decideCustomName } from '@inkeep/openknowledge-core/account-name';
import { cloudPageAddress } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainAction,
  BrainActionDeniedError,
  type BrainActionPermission,
  type BrainFieldsSchema,
  type BrainRole,
  type BrainRoleAssignment,
  type BrainRoleMutation,
  type BrainUsage,
  blockedOnlyBy,
  brainActionReasons,
  brainCapabilities,
  brainMemberCapabilities,
  brainPermissionReasons,
  brainPermissionRefusal,
  brainRoleMutationActions,
  brainRoleMutationPermission,
  CAUSES,
  type CloudBrain,
  can,
  decideLeave,
  decideSoleOwnedBrains,
  ERROR_STATUSES,
  highestWorkspaceRole,
  holdsOnlyWorkspaceRole,
  isCauseCode,
  type LocalBrain,
  type MeasureId,
  type MeasureRecord,
  type MeasureUsage,
  type MemberChange,
  type MeSchema,
  mapMeasures,
  type OpenEnum,
  PAGE_LIMIT_DEFAULT,
  PUBLIC_API_ERROR_STATUS_MAP,
  type PublicApiHandlerOutputs,
  type PublicApiInputs,
  type PublicApiOutputs,
  parseWorkspaceRoles,
  publicApiContract,
  readWorkspaceCapabilities,
  refusalData,
  type SoleOwnedBrain,
  USAGE_MEASURES,
  WORKSPACE_MEASURE_IDS,
  type WorkspaceCapabilityAction,
  type WorkspaceMeasureId,
  type WorkspaceMemberAuthority,
  type WorkspacePermission,
  type WorkspaceRosterEntry,
  type WorkspaceSchema,
  type WorkspaceScopedListInput,
  type WorkspaceUsage,
  whyNot,
  workspaceCapabilities,
  workspaceCapabilityInputs,
  workspaceMemberCallerDenial,
  workspaceMemberCapabilities,
  workspaceMemberChangeDenial,
} from '@inkeep/openknowledge-core/public-api';
import { workspaceReadOnlyMessage } from '@inkeep/openknowledge-core/public-api/action-refusal';
import { isEducationDomain } from '@inkeep/openknowledge-core/public-api-alias';
import {
  INVITATION_LIFETIME_DAYS,
  type InvitationEmailDelivery,
  knownPlanPricePeriod,
} from '@inkeep/openknowledge-core/public-api-values';
import {
  SavedThemeSchemeWriteSchema,
  savedThemeSchemeAnswer,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  BRAIN_SETTINGS,
  createSettingsService,
  type SettingsAnswer,
  type SettingsService,
  type SettingsStore,
  type StoredValues,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';
import { deriveSavedThemeName } from '@inkeep/openknowledge-core/theme/theme-plugins';
import { type StorageUsage, StorageUsageSchema } from '@inkeep/openknowledge-core/uploads';
import { publicActionRefusalError } from '@inkeep/openknowledge-server/public-brain-actions';
import { vi } from 'vitest';
import type { z } from 'zod';
import { installShellClients } from '@/cloud-web/shell-data';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import { getBrainScope } from '@/lib/brain-scope';
import type { OfferedPlan, TrialOffer } from '@/lib/plan-offers';
import { OFFERED_PLANS, PLAN_IDS, SIGN_UP_TRIALS } from '@/lib/plan-offers.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { type WorkspaceAccess, workspaceAccessOf } from '@/settings/sections/billing-view';
import {
  BRAIN_SERVER_FACTS,
  BRAIN_SERVER_STATUS,
} from '@/test-utils/brain-server-reads.test-helper';
import { assetItem, documentItem } from '@/test-utils/file-items.test-helper';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper';

type PublicWorkspace = z.input<typeof WorkspaceSchema>;
type Workspace = PublicWorkspace;
type WorkspacePlanSeed = Pick<Workspace['plan'], 'id' | 'name'> & {
  readonly trial:
    | (Omit<NonNullable<Workspace['trial']>, 'planId'> & { readonly planId?: string })
    | null;
  readonly basePlanId?: string | null;
};
type CatalogPlanSeed = OfferedPlan & { readonly offered?: boolean };
type WorkspaceBillingChange = {
  readonly plan?: WorkspacePlanSeed;
  readonly billing?: Workspace['billing'];
};
type Brain = z.infer<typeof BrainFieldsSchema>;
type Me = z.infer<typeof MeSchema>;
type SitePage = PublicApiOutputs['brains']['site']['pages']['get'];
type ListedBrain = PublicApiOutputs['brains']['list']['items'][number];
type BrainOwner = NonNullable<ListedBrain['owners']>[number];
type BrainListQuery = WorkspaceScopedListInput & {
  readonly includeUsage?: boolean;
  readonly sortBy: PublicApiInputs['brains']['list']['sortBy'] & string;
  readonly sortOrder: 'asc' | 'desc';
};
type BrainListPosition = readonly [number | null, string];
type WorkspaceRole = 'owner' | 'admin' | 'member';
type WorkspaceMember = PublicApiOutputs['workspaces']['members']['list']['items'][number];
type MemberRowDecisions = Pick<WorkspaceMember, 'capabilities'>;
type SettingsApiMemberSeed = Omit<
  WorkspaceMember,
  keyof MemberRowDecisions | 'user' | 'createdAt' | 'updatedAt'
> &
  Omit<WorkspaceMember['user'], 'image'> & {
    readonly image?: string | null;
    readonly createdAt?: string;
    readonly updatedAt?: string | null;
    readonly decisions?: MemberRowDecisions;
    readonly ownsAlone?: readonly SoleOwnedBrain[];
  };
type WorkspaceInvitation = Extract<
  PublicApiOutputs['workspaces']['invitations']['list']['items'][number],
  { readonly kind: 'workspace' }
>;
type SavedTheme = PublicApiOutputs['me']['settings']['themes']['create'];
type InvitationForYou = Extract<
  PublicApiHandlerOutputs['me']['invitations']['list']['items'][number],
  { kind: 'workspace' }
>;
type FileInvitationForYou = Extract<
  PublicApiHandlerOutputs['me']['invitations']['list']['items'][number],
  { kind: 'document' }
>;
type SharedFileSeed = PublicApiOutputs['me']['sharedDocuments']['list']['items'][number];
export type SettingsApiDocumentShare =
  PublicApiOutputs['brains']['documentShares']['list']['items'][number];
type CompanyWorkspace = PublicApiOutputs['me']['joinableWorkspaces']['list']['items'][number];
type ApprovedCompanyDomain =
  PublicApiOutputs['workspaces']['companyDomains']['list']['items'][number];

export type SettingsApiOperation =
  | 'me.get'
  | 'me.sessions.list'
  | 'me.sessions.end'
  | 'me.update'
  | 'me.deletion.reactivate'
  | 'me.settings.get'
  | 'me.settings.update'
  | 'me.settings.themes.list'
  | 'me.settings.themes.create'
  | 'me.settings.themes.update'
  | 'me.settings.themes.delete'
  | 'me.joinableWorkspaces.list'
  | 'me.invitations.list'
  | 'me.sharedDocuments.list'
  | 'me.brains.markOpened'
  | 'me.invitations.accept'
  | 'me.invitations.decline'
  | 'workspaces.list'
  | 'workspaces.get'
  | 'workspaces.create'
  | 'workspaces.join'
  | 'workspaces.update'
  | 'workspaces.members.list'
  | 'workspaces.members.get'
  | 'workspaces.members.update'
  | 'workspaces.members.remove'
  | 'workspaces.leave'
  | 'workspaces.invitations.list'
  | 'workspaces.invitations.create'
  | 'workspaces.invitations.resend'
  | 'workspaces.invitations.delete'
  | 'workspaces.companyDomains.list'
  | 'workspaces.companyDomains.approve'
  | 'workspaces.companyDomains.remove'
  | 'workspaces.billing.checkout.create'
  | 'workspaces.billing.portal.create'
  | 'workspaces.trial.update'
  | 'plans.list'
  | 'plans.get'
  | 'trialOffers.list'
  | 'workspaces.delete'
  | 'brains.list'
  | 'brains.get'
  | 'brains.update'
  | 'brains.delete'
  | 'brains.transfer'
  | 'brains.transfers.preview'
  | 'brains.members.list'
  | 'brains.members.add'
  | 'brains.members.update'
  | 'brains.members.remove'
  | 'brains.leave'
  | 'brains.audience.get'
  | 'brains.audience.update'
  | 'brains.settings.get'
  | 'brains.settings.update'
  | 'brains.site.pages.list'
  | 'brains.site.pages.get'
  | 'brains.site.pages.unpublish'
  | 'brains.space.get'
  | 'brains.space.documents.list'
  | 'brains.space.assets.list'
  | 'brains.documents.delete'
  | 'brains.assets.delete'
  | 'brains.trash.list'
  | 'brains.trash.restore'
  | 'brains.trash.delete'
  | 'brains.trash.empty'
  | 'brains.files.list'
  | 'brains.documents.content.lookup'
  | 'brains.documents.lookup'
  | 'brains.documents.get'
  | 'brains.skills.list'
  | 'brains.bootstrap.get'
  | 'brains.server.get'
  | 'brains.server.status.get'
  | 'brains.documentShares.list'
  | 'brains.documents.access.remove'
  | 'uploads.usage';

type SettingsApiScope = 'project' | 'account' | 'fetch';

interface SettingsApiRequest {
  readonly operation: SettingsApiOperation;
  readonly scope: SettingsApiScope;
  readonly method: string;
  readonly url: string;
  readonly destination: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly init: RequestInit;
  readonly keepalive: boolean;
}

export type SettingsApiFailure =
  | {
      readonly status: number;
      readonly code?: string;
      readonly data?: unknown;
      readonly message?: string;
      readonly applied?: boolean;
    }
  | {
      readonly status: number;
      readonly code?: string;
      readonly uncheckedData: unknown;
      readonly message?: string;
      readonly applied?: boolean;
    }
  | { readonly answer: 'none'; readonly applied: boolean };

interface SettingsApiHold {
  readonly reached: Promise<SettingsApiRequest>;
  release(): void;
}

interface SettingsApiHoldOptions {
  readonly phase?: 'request' | 'answer';
  readonly only?: (request: SettingsApiRequest) => boolean;
}

export interface SettingsApiWorkspaceSeed {
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly createdAt?: string;
  readonly description?: string;
  readonly role?: WorkspaceRole;
  readonly kind?: Workspace['kind'];
  readonly canInviteMembers?: boolean;
  readonly members?: readonly SettingsApiMemberSeed[];
  readonly membersChangeUnsettled?: boolean;
  readonly invitations?: readonly Omit<
    WorkspaceInvitation,
    'workspaceId' | 'invitedBy' | 'updatedAt'
  >[];
  readonly plan?: WorkspacePlanSeed;
  readonly billing?: Workspace['billing'];
  readonly access?: WorkspaceAccess;
  readonly canCreateBrains?: boolean;
  readonly canDelete?: boolean;
  readonly canManageMembers?: boolean;
  readonly canViewAdmin?: boolean;
  readonly brainLimitReached?: boolean;
  readonly brainLimit?: number;
  readonly companyDomains?: readonly string[];
  readonly memberSentInvitationIds?: readonly string[];
  readonly usageLimits?: SettingsApiUsageLimits;
}

export type SettingsApiUsageLimits = Partial<MeasureRecord<WorkspaceMeasureId, number | null>>;

export interface SettingsApiStoredBytes {
  readonly text?: number;
  readonly files?: number;
}

interface StoredBytes {
  readonly text: number;
  readonly files: number;
}

export interface SettingsApiPrivateBrainSeed {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly storedBytes?: SettingsApiStoredBytes;
}

interface SettingsApiPrivateBrainState {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly storedBytes: StoredBytes;
}

interface SettingsApiBrainPerson {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image?: string | null;
  readonly role: BrainRole | null;
  readonly workspaceIds: readonly string[];
  readonly files?: number;
  readonly guestOf?: readonly string[];
  readonly acceptedFileInvitation?: boolean;
}

export interface SettingsApiBrainSeed {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly description?: string;
  readonly status?: Brain['status'];
  readonly audience?: Brain['audience'];
  readonly people?: readonly SettingsApiBrainPerson[];
  readonly role?: BrainRole;
  readonly usage?: Partial<StorageUsage>;
  readonly storedBytes?: SettingsApiStoredBytes;
  readonly lastOpenedAt?: string;
  readonly createdAt?: string;
}

interface SettingsApiBrainState {
  brain: Brain;
  role: BrainRole;
  accountNamed: boolean;
  readonly roleRevisions: Map<string, number>;
  people: SettingsApiBrainPerson[];
  usage: StorageUsage;
  storedBytes: StoredBytes;
  lastOpenedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AccountSettingsState {
  readonly store: SettingsStore;
  readonly service: SettingsService<AccountSettingsList>;
  themes: SavedTheme[];
}

type SettingsTheme = PublicApiOutputs['me']['settings']['themes']['list']['items'][number];

interface SettingsApiThemeSeed {
  readonly id: SettingsTheme['id'];
  readonly scheme: SettingsTheme['scheme'];
}

export type SettingsApiMemberGrants = 'applied' | 'pending';

export interface SettingsApiBrainSettingsSeed {
  readonly stored?: StoredValues;
  readonly unreadable?: UnreadableSettings;
  readonly misplaced?: readonly string[];
}

interface SettingsApiBrainSettingsState {
  stored: StoredValues;
  unreadable: UnreadableSettings | null;
  misplaced: readonly string[];
}

export interface SettingsApiBrainSettingsChange {
  readonly set?: StoredValues;
  readonly reset?: readonly string[];
}

export interface SettingsApiSignIn {
  readonly name: string;
  readonly image: string | null;
  readonly customName: string | null;
}

export interface SettingsApiOptions {
  readonly account?: Me | null;
  readonly signIn?: SettingsApiSignIn;
  readonly sessions?: PublicApiOutputs['me']['sessions']['list'];
  readonly brainSettings?: Readonly<Record<string, SettingsApiBrainSettingsSeed>>;
  readonly memberGrants?: SettingsApiMemberGrants;
  readonly invitationEmail?: OpenEnum<InvitationEmailDelivery>;
  readonly settings?: StoredValues;
  readonly workspaces?: readonly SettingsApiWorkspaceSeed[];
  readonly brains?: readonly SettingsApiBrainSeed[];
  readonly localBrain?: LocalBrain;
  readonly privateBrains?: readonly SettingsApiPrivateBrainSeed[];
  readonly themes?: readonly SettingsApiThemeSeed[];
  readonly invitationsForYou?: readonly InvitationForYou[];
  readonly fileInvitationsForYou?: readonly FileInvitationForYou[];
  readonly fileInvitationBrainPath?: string;
  readonly sharedFilePages?: readonly (readonly SharedFileSeed[])[];
  readonly companyWorkspaces?: readonly CompanyWorkspace[];
  readonly plans?: readonly CatalogPlanSeed[];
  readonly trialOffers?: readonly TrialOffer[];
  readonly sitePages?: Readonly<Record<string, readonly SitePage[]>>;
  readonly trash?: Readonly<Record<string, SettingsApiTrashSeed>>;
  readonly leftWorkspaces?: PublicApiOutputs['me']['deletion']['reactivate']['leftWorkspaces'];
  readonly space?: Readonly<Record<string, SettingsApiSpaceSeed>>;
  readonly documentShares?: Readonly<Record<string, readonly SettingsApiDocumentShare[]>>;
}

export type SettingsApiSpace = PublicApiOutputs['brains']['space']['get'];
export type SettingsApiSpaceDocument = PublicApiOutputs['brains']['space']['documents']['get'];
export type SettingsApiSpaceAsset = PublicApiOutputs['brains']['space']['assets']['get'];

export interface SettingsApiSpaceSeed {
  readonly space: SettingsApiSpace;
  readonly documents: readonly SettingsApiSpaceDocument[];
  readonly assets: readonly SettingsApiSpaceAsset[];
}

interface SettingsApiSpaceState {
  space: SettingsApiSpace;
  documents: SettingsApiSpaceDocument[];
  assets: SettingsApiSpaceAsset[];
}

export type SettingsApiTrashEntry =
  PublicApiHandlerOutputs['brains']['trash']['list']['items'][number];

export interface SettingsApiTrashSeed {
  readonly entries: readonly SettingsApiTrashEntry[];
  readonly retentionDays?: number;
  readonly restoredPaths?: Readonly<Record<string, string>>;
  readonly entriesEmptyLeaves?: number;
}

interface SettingsApiTrashState {
  entries: SettingsApiTrashEntry[];
  readonly retentionDays: number;
  readonly restoredPaths: Readonly<Record<string, string>>;
  readonly entriesEmptyLeaves: number;
}

export interface SettingsApiFake {
  account: Me | null;
  signIn: SettingsApiSignIn;
  sessions: PublicApiOutputs['me']['sessions']['list'];
  workspaces: Workspace[];
  memberGrants: SettingsApiMemberGrants;
  invitationEmail: OpenEnum<InvitationEmailDelivery>;
  readonly members: Map<string, SettingsApiMemberSeed[]>;
  readonly invitations: Map<string, WorkspaceInvitation[]>;
  invitationsForYou: InvitationForYou[];
  fileInvitationsForYou: FileInvitationForYou[];
  sharedFilePages: (readonly SharedFileSeed[])[];
  companyWorkspaces: CompanyWorkspace[];
  readonly brains: Map<string, SettingsApiBrainState>;
  readonly failedCreations: Map<string, CloudBrain>;
  readonly brainReadGates: Map<string, Promise<void>>;
  readonly trash: Map<string, SettingsApiTrashState>;
  readonly space: Map<string, SettingsApiSpaceState>;
  readonly documentShares: Map<string, SettingsApiDocumentShare[]>;
  plans: CatalogPlanSeed[];
  trialOffers: TrialOffer[];
  readonly sessionUrls: { checkout: string; portal: string };
  readonly requests: SettingsApiRequest[];
  readonly violations: Error[];
  serverNow: () => number;
  accountSettings(): Promise<SettingsAnswer<AccountSettingsList>>;
  changeAccountSettings(set?: StoredValues, reset?: readonly string[]): Promise<void>;
  readonly brainSettings: Map<string, SettingsApiBrainSettingsState>;
  changeBrainSettings(brainId: string, change: SettingsApiBrainSettingsChange): void;
  setBrainSettingsUnreadable(brainId: string, unreadable: UnreadableSettings | null): void;
  setBrainRole(brainId: string, role: BrainRole): void;
  setBilling(workspaceId: string, change: WorkspaceBillingChange): void;
  setUsageUnavailable(workspaceId: string, unavailable: boolean): void;
  setMembersChangeUnsettled(workspaceId: string, unsettled: boolean): void;
  setUsageLimits(workspaceId: string, limits: SettingsApiUsageLimits): void;
  applyMemberGrants(): void;
  hold(operation: SettingsApiOperation, options?: SettingsApiHoldOptions): SettingsApiHold;
  replaceEveryAnswer(operation: SettingsApiOperation, uncheckedBody: unknown): void;
  failNext(operation: SettingsApiOperation, failure: SettingsApiFailure): void;
  failEvery(
    operation: SettingsApiOperation,
    failure: SettingsApiFailure,
    only?: (request: SettingsApiRequest) => boolean,
  ): () => void;
  uninstall(): void;
}

const SETTINGS_API_DOMAIN_APPROVER = {
  userId: 'user_domain_approver_000000000000000',
  name: 'Ana',
  image: null,
  email: 'ana@acme.test',
} as const;

export const SETTINGS_API_ACCOUNT: Me = {
  userId: 'user_settings_reader_00000000000000',
  name: 'Sam',
  email: 'sam@example.com',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};

type ValidationResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly unknown[] };

interface StandardSchema {
  readonly '~standard': {
    readonly validate: (value: unknown) => ValidationResult | Promise<ValidationResult>;
  };
}

interface ContractProcedure {
  readonly '~orpc': {
    readonly inputSchemas?: readonly StandardSchema[];
    readonly outputSchemas?: readonly StandardSchema[];
    readonly errorMap: Readonly<Record<string, { readonly data?: StandardSchema } | undefined>>;
    readonly route?: { readonly outputStructure?: string };
  };
}

interface ContractRoute {
  readonly procedure: ContractProcedure;
  readonly method: string;
  readonly path: RegExp;
}

const BRAIN_PATH = '/v1/(?:workspaces/[^/]+/)?brains/(?<brainId>[^/]+)';

const WORKSPACE_BRAIN_PATH = /\/v1\/workspaces\/(?<workspace>[^/]+)\/brains\/(?<brain>[^/]+)/;

const UNRESOLVED_BRAIN_ID = '00000000-0000-0000-0000-000000000000';

const DESTINATION_BRAIN = /^\/(?:brains|projects)\/(?<brainId>[^/]+)$/;

const ROUTES = {
  'me.sessions.list': {
    procedure: publicApiContract.me.sessions.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/me\/sessions$/,
  },
  'me.sessions.end': {
    procedure: publicApiContract.me.sessions.end,
    method: 'DELETE',
    path: /^(?<at>.*)\/v1\/me\/sessions\/(?<sessionId>[^/]+)$/,
  },
  'me.get': { procedure: publicApiContract.me.get, method: 'GET', path: /^(?<at>.*)\/v1\/me$/ },
  'me.update': {
    procedure: publicApiContract.me.update,
    method: 'PATCH',
    path: /^(?<at>.*)\/v1\/me$/,
  },
  'me.deletion.reactivate': {
    procedure: publicApiContract.me.deletion.reactivate,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/me\/deletion\/reactivate$/,
  },
  'me.settings.get': {
    procedure: publicApiContract.me.settings.get,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/me\/settings$/,
  },
  'me.settings.update': {
    procedure: publicApiContract.me.settings.update,
    method: 'PATCH',
    path: /^(?<at>.*)\/v1\/me\/settings$/,
  },
  'me.settings.themes.list': {
    procedure: publicApiContract.me.settings.themes.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/me\/settings\/themes$/,
  },
  'me.settings.themes.create': {
    procedure: publicApiContract.me.settings.themes.create,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/me\/settings\/themes$/,
  },
  'me.settings.themes.update': {
    procedure: publicApiContract.me.settings.themes.update,
    method: 'PATCH',
    path: /^(?<at>.*)\/v1\/me\/settings\/themes\/(?<themeId>[^/]+)$/,
  },
  'me.settings.themes.delete': {
    procedure: publicApiContract.me.settings.themes.delete,
    method: 'DELETE',
    path: /^(?<at>.*)\/v1\/me\/settings\/themes\/(?<themeId>[^/]+)$/,
  },
  'me.joinableWorkspaces.list': {
    procedure: publicApiContract.me.joinableWorkspaces.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/me\/joinable-workspaces$/,
  },
  'me.invitations.list': {
    procedure: publicApiContract.me.invitations.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/me\/invitations$/,
  },
  'me.sharedDocuments.list': {
    procedure: publicApiContract.me.sharedDocuments.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/me\/shared-documents$/,
  },
  'me.brains.markOpened': {
    procedure: publicApiContract.me.brains.markOpened,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/me\/brains\/(?<brainId>[^/]+)\/mark-opened$/,
  },
  'me.invitations.accept': {
    procedure: publicApiContract.me.invitations.accept,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/me\/invitations\/(?<invitationId>[^/]+)\/accept$/,
  },
  'me.invitations.decline': {
    procedure: publicApiContract.me.invitations.decline,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/me\/invitations\/(?<invitationId>[^/]+)\/decline$/,
  },
  'workspaces.list': {
    procedure: publicApiContract.workspaces.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces$/,
  },
  'workspaces.get': {
    procedure: publicApiContract.workspaces.get,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)$/,
  },
  'workspaces.create': {
    procedure: publicApiContract.workspaces.create,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces$/,
  },
  'workspaces.join': {
    procedure: publicApiContract.workspaces.join,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/join$/,
  },
  'workspaces.update': {
    procedure: publicApiContract.workspaces.update,
    method: 'PATCH',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)$/,
  },
  'workspaces.members.list': {
    procedure: publicApiContract.workspaces.members.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/members$/,
  },
  'workspaces.members.get': {
    procedure: publicApiContract.workspaces.members.get,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/members\/(?<userId>[^/]+)$/,
  },
  'workspaces.members.update': {
    procedure: publicApiContract.workspaces.members.update,
    method: 'PATCH',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/members\/(?<userId>[^/]+)$/,
  },
  'workspaces.members.remove': {
    procedure: publicApiContract.workspaces.members.remove,
    method: 'DELETE',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/members\/(?<userId>[^/]+)$/,
  },
  'workspaces.leave': {
    procedure: publicApiContract.workspaces.leave,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/leave$/,
  },
  'workspaces.invitations.list': {
    procedure: publicApiContract.workspaces.invitations.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/invitations$/,
  },
  'workspaces.invitations.create': {
    procedure: publicApiContract.workspaces.invitations.create,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/invitations$/,
  },
  'workspaces.invitations.resend': {
    procedure: publicApiContract.workspaces.invitations.resend,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/invitations\/(?<invitationId>[^/]+)\/resend$/,
  },
  'workspaces.invitations.delete': {
    procedure: publicApiContract.workspaces.invitations.delete,
    method: 'DELETE',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/invitations\/(?<invitationId>[^/]+)$/,
  },
  'workspaces.companyDomains.list': {
    procedure: publicApiContract.workspaces.companyDomains.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/company-domains$/,
  },
  'workspaces.companyDomains.approve': {
    procedure: publicApiContract.workspaces.companyDomains.approve,
    method: 'PUT',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/company-domains\/(?<domain>[^/]+)$/,
  },
  'workspaces.companyDomains.remove': {
    procedure: publicApiContract.workspaces.companyDomains.remove,
    method: 'DELETE',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/company-domains\/(?<domain>[^/]+)$/,
  },
  'workspaces.billing.checkout.create': {
    procedure: publicApiContract.workspaces.billing.checkout.create,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/billing\/checkout$/,
  },
  'workspaces.billing.portal.create': {
    procedure: publicApiContract.workspaces.billing.portal.create,
    method: 'POST',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/billing\/portal$/,
  },
  'workspaces.trial.update': {
    procedure: publicApiContract.workspaces.trial.update,
    method: 'PATCH',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/trial$/,
  },
  'plans.list': {
    procedure: publicApiContract.plans.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/plans$/,
  },
  'plans.get': {
    procedure: publicApiContract.plans.get,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/plans\/(?<planId>[^/]+)$/,
  },
  'trialOffers.list': {
    procedure: publicApiContract.trialOffers.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/trial-offers$/,
  },
  'workspaces.delete': {
    procedure: publicApiContract.workspaces.delete,
    method: 'DELETE',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)$/,
  },
  'brains.list': {
    procedure: publicApiContract.brains.list,
    method: 'GET',
    path: /^(?<at>.*)\/v1\/workspaces\/(?<workspaceId>[^/]+)\/brains$/,
  },
  'brains.get': {
    procedure: publicApiContract.brains.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}$`),
  },
  'brains.update': {
    procedure: publicApiContract.brains.update,
    method: 'PATCH',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}$`),
  },
  'brains.delete': {
    procedure: publicApiContract.brains.delete,
    method: 'DELETE',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}$`),
  },
  'brains.transfer': {
    procedure: publicApiContract.brains.transfer,
    method: 'POST',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/transfer$`),
  },
  'brains.transfers.preview': {
    procedure: publicApiContract.brains.transfers.preview,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/transfers/preview$`),
  },
  'brains.members.list': {
    procedure: publicApiContract.brains.members.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/members$`),
  },
  'brains.leave': {
    procedure: publicApiContract.brains.leave,
    method: 'POST',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/leave$`),
  },
  'brains.members.add': {
    procedure: publicApiContract.brains.members.add,
    method: 'POST',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/members$`),
  },
  'brains.members.update': {
    procedure: publicApiContract.brains.members.update,
    method: 'PATCH',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/members/(?<userId>[^/]+)$`),
  },
  'brains.members.remove': {
    procedure: publicApiContract.brains.members.remove,
    method: 'DELETE',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/members/(?<userId>[^/]+)$`),
  },
  'brains.audience.get': {
    procedure: publicApiContract.brains.audience.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/audience$`),
  },
  'brains.audience.update': {
    procedure: publicApiContract.brains.audience.update,
    method: 'PUT',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/audience$`),
  },
  'brains.settings.get': {
    procedure: publicApiContract.brains.settings.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/settings$`),
  },
  'brains.settings.update': {
    procedure: publicApiContract.brains.settings.update,
    method: 'PATCH',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/settings$`),
  },
  'brains.site.pages.list': {
    procedure: publicApiContract.brains.site.pages.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/site/pages$`),
  },
  'brains.site.pages.get': {
    procedure: publicApiContract.brains.site.pages.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/site/pages/(?<pageId>[^/]+)$`),
  },
  'brains.site.pages.unpublish': {
    procedure: publicApiContract.brains.site.pages.unpublish,
    method: 'POST',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/site/pages/(?<pageId>[^/]+)/unpublish$`),
  },
  'brains.space.get': {
    procedure: publicApiContract.brains.space.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/space$`),
  },
  'brains.space.documents.list': {
    procedure: publicApiContract.brains.space.documents.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/space/documents$`),
  },
  'brains.space.assets.list': {
    procedure: publicApiContract.brains.space.assets.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/space/assets$`),
  },
  'brains.documents.delete': {
    procedure: publicApiContract.brains.documents.delete,
    method: 'DELETE',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/documents/(?<documentId>[^/]+)$`),
  },
  'brains.assets.delete': {
    procedure: publicApiContract.brains.assets.delete,
    method: 'DELETE',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/assets/(?<assetId>[^/]+)$`),
  },
  'brains.trash.list': {
    procedure: publicApiContract.brains.trash.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/trash$`),
  },
  'brains.trash.restore': {
    procedure: publicApiContract.brains.trash.restore,
    method: 'POST',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/trash/(?<entryId>[^/]+)/restore$`),
  },
  'brains.trash.delete': {
    procedure: publicApiContract.brains.trash.delete,
    method: 'DELETE',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/trash/(?<entryId>[^/]+)$`),
  },
  'brains.trash.empty': {
    procedure: publicApiContract.brains.trash.empty,
    method: 'DELETE',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/trash$`),
  },
  'brains.files.list': {
    procedure: publicApiContract.brains.files.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/files$`),
  },
  'brains.documents.content.lookup': {
    procedure: publicApiContract.brains.documents.content.lookup,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/documents/content$`),
  },
  'brains.documents.lookup': {
    procedure: publicApiContract.brains.documents.lookup,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/documents/lookup$`),
  },
  'brains.documents.get': {
    procedure: publicApiContract.brains.documents.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/documents/(?<documentId>(?!lookup$|content$)[^/]+)$`),
  },
  'brains.bootstrap.get': {
    procedure: publicApiContract.brains.bootstrap.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/bootstrap$`),
  },
  'brains.server.get': {
    procedure: publicApiContract.brains.server.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/server$`),
  },
  'brains.server.status.get': {
    procedure: publicApiContract.brains.server.status.get,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/server/status$`),
  },
  'brains.skills.list': {
    procedure: publicApiContract.brains.skills.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/skills$`),
  },
  'brains.documentShares.list': {
    procedure: publicApiContract.brains.documentShares.list,
    method: 'GET',
    path: new RegExp(`^(?<at>.*)${BRAIN_PATH}/document-shares$`),
  },
  'brains.documents.access.remove': {
    procedure: publicApiContract.brains.documents.access.remove,
    method: 'DELETE',
    path: new RegExp(
      `^(?<at>.*)${BRAIN_PATH}/documents/(?<documentId>[^/]+)/access/(?<userId>[^/]+)$`,
    ),
  },
} as const satisfies Record<Exclude<SettingsApiOperation, 'uploads.usage'>, ContractRoute>;

type ContractOperation = keyof typeof ROUTES;

type ErrorStatusMap = typeof ERROR_STATUSES;

type DeclaredCode<O extends ContractOperation> = Extract<
  keyof (typeof ROUTES)[O]['procedure']['~orpc']['errorMap'],
  keyof ErrorStatusMap
>;

const USAGE_PATH = /^(?<at>.*)\/v1\/brains\/[^/]+\/uploads\/usage$/;

const FAKE_CREATED_AT = '2026-09-01T09:00:00.000Z';

function measured(id: MeasureId, used: number, limit: number | null): MeasureUsage {
  return {
    unit: USAGE_MEASURES[id].unit,
    used,
    limit,
    status: limit !== null && used > limit ? 'over' : 'within',
  };
}

function brainUsage(stored: StoredBytes): BrainUsage {
  return {
    documentStorage: measured('documentStorage', stored.text, null),
    assetStorage: measured('assetStorage', stored.files, null),
  };
}

function storedBytesOf(seed: SettingsApiStoredBytes = {}): StoredBytes {
  return { text: seed.text ?? 0, files: seed.files ?? 0 };
}

const DEFAULT_USAGE_LIMITS = {
  documentStorage: 10_000_000_000,
  assetStorage: 50_000_000_000,
} as const;

function usageLimitsOf(
  seed: Pick<SettingsApiWorkspaceSeed, 'usageLimits' | 'brainLimit'> = {},
): Required<SettingsApiUsageLimits> {
  const limits = seed.usageLimits ?? {};
  return {
    documentStorage:
      limits.documentStorage === undefined
        ? DEFAULT_USAGE_LIMITS.documentStorage
        : limits.documentStorage,
    assetStorage:
      limits.assetStorage === undefined ? DEFAULT_USAGE_LIMITS.assetStorage : limits.assetStorage,
    brainCount: limits.brainCount === undefined ? (seed.brainLimit ?? null) : limits.brainCount,
  };
}

type Answer =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'response'; readonly response: Response }
  | {
      readonly kind: 'error';
      readonly code: string;
      readonly message: string;
      readonly data?: unknown;
      readonly unchecked?: true;
    };

function ok(body: unknown): Answer {
  return { kind: 'ok', body };
}

const MEMBER_REFUSAL_CODES = {
  insufficient_role: 'INSUFFICIENT_ROLE',
  self: 'SELF',
  member_removed: 'MEMBER_REMOVED',
  last_owner: 'LAST_OWNER',
} as const;

function refusal<O extends ContractOperation>(
  _operation: O,
  code: DeclaredCode<O>,
  message: string,
  data?: unknown,
): Answer {
  return { kind: 'error', code, message, data };
}

function workspaceHidden(): Answer {
  return {
    kind: 'error',
    code: 'NOT_FOUND',
    message: 'Workspace not found',
    data: { resource: 'workspace' },
  };
}

function billingUnreadable(): Answer {
  return {
    kind: 'response',
    response: Response.json(
      { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
      { status: 500 },
    ),
  };
}

interface Mint {
  revision(prefix: 'us1'): string;
  themeEtag(userId: string, themeId: string): string;
}

function createMint(): Mint {
  let revisions = 0;
  const next = () => {
    revisions += 1;
    return revisions.toString(16).padStart(64, '0');
  };
  return {
    revision: (prefix) => `${prefix}.fake.s2.${next()}`,
    themeEtag: (userId, themeId) => `"${userId}.${themeId}.${next()}"`,
  };
}

class SettingsApiContractViolation extends Error {
  override name = 'SettingsApiContractViolation';
}

async function validated(schema: StandardSchema, value: unknown, what: string): Promise<unknown> {
  const result = await schema['~standard'].validate(value);
  if (result.issues !== undefined)
    throw new SettingsApiContractViolation(
      `the settings fake answered ${what} outside the contract: ${JSON.stringify(result.issues)}`,
    );
  return result.value;
}

function statusOf(code: string): number | undefined {
  return Object.hasOwn(ERROR_STATUSES, code)
    ? ERROR_STATUSES[code as keyof ErrorStatusMap]
    : undefined;
}

function declaredCodeFor(procedure: ContractProcedure, status: number): string | undefined {
  const declared = Object.keys(procedure['~orpc'].errorMap).filter(
    (code) => statusOf(code) === status,
  );
  return (
    declared.find((code) => !isCauseCode(code)) ??
    declared.find((code) => code === 'CONCURRENT_OPERATION') ??
    declared[0]
  );
}

function legacyReasonFields(reason: unknown): Readonly<Record<string, unknown>> {
  switch (reason) {
    case 'seat_payment_failed':
      return { seatRefusal: 'payment_failed' };
    case 'seat_billing_blocked':
      return { seatRefusal: 'billing_blocked' };
    case 'seat_billing_unavailable':
      return { seat: true };
    default:
      return {};
  }
}

function legacyCauseOf(
  procedure: ContractProcedure,
  status: number,
  data: unknown,
): { readonly code: string; readonly data: unknown } | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const {
    reason,
    retryable: _retryable,
    type: _type,
    reasons,
    ...rest
  } = data as Readonly<Record<string, unknown>>;
  if (reason === undefined && reasons === undefined && Object.keys(rest).length === 0)
    return undefined;
  for (const code of Object.keys(procedure['~orpc'].errorMap)) {
    if (!isCauseCode(code) || statusOf(code) !== status) continue;
    const cause = CAUSES[code];
    const fields = {
      ...rest,
      ...(reasons === undefined ? {} : { reasons }),
      ...(typeof cause.legacyReason === 'function'
        ? { domainRefusal: reason, ...legacyReasonFields(reason) }
        : {}),
    };
    const legacy =
      typeof cause.legacyReason === 'function' ? cause.legacyReason(fields) : cause.legacyReason;
    if (legacy !== (reason ?? null)) continue;
    if (cause.data === undefined) {
      if (Object.keys(rest).length === 0) return { code, data: undefined };
      continue;
    }
    const read = cause.data.safeParse(fields);
    if (read.success) return { code, data: read.data };
  }
  return undefined;
}

function injectedFailure(
  procedure: ContractProcedure,
  status: number,
  data: unknown,
): { readonly code: string; readonly data: unknown } | undefined {
  const cause = legacyCauseOf(procedure, status, data);
  if (cause !== undefined) return cause;
  const code = declaredCodeFor(procedure, status);
  return code === undefined ? undefined : { code, data };
}

async function contractResponse(operation: ContractOperation, answer: Answer): Promise<Response> {
  const procedure: ContractProcedure = ROUTES[operation].procedure;
  if (answer.kind === 'response') return answer.response;
  if (answer.kind === 'ok') {
    const [schema] = procedure['~orpc'].outputSchemas ?? [];
    if (schema === undefined) throw new Error(`${operation} declares no output schema`);
    const answered = await validated(schema, answer.body, operation);
    if (procedure['~orpc'].route?.outputStructure !== 'detailed') return Response.json(answered);
    const { status, headers, body } = answered as {
      readonly status: number;
      readonly headers: Record<string, string>;
      readonly body?: unknown;
    };
    return body === undefined
      ? new Response(null, { status, headers })
      : Response.json(body, { status, headers });
  }
  const { code } = answer;
  const status = statusOf(code);
  if (status === undefined || !Object.hasOwn(procedure['~orpc'].errorMap, code))
    throw new SettingsApiContractViolation(
      `the settings fake answered ${operation} outside the contract: it declares no ${code}`,
    );
  const dataSchema = procedure['~orpc'].errorMap[code]?.data;
  if (dataSchema !== undefined && answer.unchecked !== true)
    await validated(dataSchema, answer.data, `${operation} ${code} data`);
  return Response.json(
    {
      code,
      message: answer.message,
      ...(answer.data === undefined ? {} : { data: answer.data }),
    },
    { status },
  );
}

function accountDeactivatedResponse(): Response {
  return Response.json(
    {
      code: 'FORBIDDEN',
      message:
        'This account was deleted. Reactivate it from a browser signed in after the deletion, or sign out.',
      data: { reason: CLOUD_AUTH_ERROR.accountDeactivated },
    },
    {
      status: PUBLIC_API_ERROR_STATUS_MAP.FORBIDDEN,
      headers: {
        'cache-control': 'no-store',
        [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.accountDeactivated,
      },
    },
  );
}

function signedOutResponse(): Response {
  return Response.json(
    { code: 'UNAUTHORIZED', message: 'A control-plane credential is required' },
    {
      status: PUBLIC_API_ERROR_STATUS_MAP.UNAUTHORIZED,
      headers: { 'cache-control': 'no-store' },
    },
  );
}

const NOTIFICATIONS_PATH = /\/v1\/me\/notifications(?:\/mark-read)?$/;

const DEACTIVATED_ACCOUNT_OPERATIONS: ReadonlySet<SettingsApiOperation> = new Set([
  'me.get',
  'me.deletion.reactivate',
]);

const BRAIN_API_OPERATIONS: ReadonlySet<SettingsApiOperation> = new Set([
  'brains.settings.get',
  'brains.settings.update',
  'brains.trash.list',
  'brains.trash.restore',
  'brains.trash.delete',
  'brains.trash.empty',
]);

function deactivatedAccountAnswer(operation: ContractOperation): Promise<Response> | Response {
  return BRAIN_API_OPERATIONS.has(operation)
    ? contractResponse(operation, refusal(operation, 'UNAUTHORIZED', 'Sign in to continue.'))
    : accountDeactivatedResponse();
}

function namesPrincipalMismatch(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    Reflect.get(data, 'reason') === 'principal_mismatch'
  );
}

function principalMismatchResponse(): Response {
  return Response.json(
    {
      code: 'CONFLICT',
      message: 'This request was made for a different account.',
      data: { reason: 'principal_mismatch' },
    },
    {
      status: PUBLIC_API_ERROR_STATUS_MAP.CONFLICT,
      headers: {
        'cache-control': 'no-store',
        [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.principalMismatch,
      },
    },
  );
}

function offeredPlan(
  plans: readonly CatalogPlanSeed[],
  kind: Workspace['kind'],
  paid: boolean,
): CatalogPlanSeed | undefined {
  return plans.find(
    (plan) => plan.offered !== false && plan.paid === paid && plan.workspaceKind === kind,
  );
}

function publicPlan({ offered: _offered, ...plan }: CatalogPlanSeed): OfferedPlan {
  return plan;
}

function changedTrialPlan(
  workspace: Workspace,
  plans: readonly CatalogPlanSeed[],
  status: PublicApiInputs['workspaces']['trial']['update']['status'],
): WorkspacePlanSeed {
  const { trial } = workspace;
  if (trial === null)
    throw new Error('The fake has no trial to leave or rejoin; refuse with failNext instead');
  const planId = status === 'active' ? trial.planId : workspace.basePlanId;
  const plan =
    status === trial.status ? workspace.plan : plans.find((candidate) => candidate.id === planId);
  if (plan === undefined) throw new Error(`The fake has no plan to move ${workspace.kind} to`);
  return { id: plan.id, name: plan.name, trial: { ...trial, status } };
}

function seededPlan(
  seed: WorkspacePlanSeed,
  plans: readonly CatalogPlanSeed[],
  kind: Workspace['kind'],
  inheritedBasePlanId: string | null,
): Pick<Workspace, 'plan' | 'trial' | 'basePlanId'> {
  const basePlanId = seed.basePlanId === undefined ? inheritedBasePlanId : seed.basePlanId;
  const paid = seed.id !== basePlanId;
  const catalog =
    plans.find((plan) => plan.id === seed.id) ??
    offeredPlan(plans, kind, paid) ??
    offeredPlan(OFFERED_PLANS, kind, true);
  if (catalog === undefined) throw new Error(`The fake has no plan for ${kind}`);
  const trialPlanId = offeredPlan(plans, kind, true)?.id ?? seed.id;
  return {
    basePlanId,
    plan: {
      ...publicPlan(catalog),
      id: seed.id,
      name: seed.name,
      workspaceKind: kind,
      paid,
      prices: catalog.prices.flatMap((price) => {
        const period = knownPlanPricePeriod(price.period);
        return period === undefined ? [] : [{ ...price, period }];
      }),
    },
    trial: seed.trial === null ? null : { ...seed.trial, planId: seed.trial.planId ?? trialPlanId },
  };
}

function memberInvitesOn(kind: Workspace['kind'], companyDomainApproved: boolean): boolean {
  return kind === 'team' && companyDomainApproved;
}

function rolesOf(role: string | null): WorkspaceRole[] {
  return parseWorkspaceRoles(role ?? '');
}

function workspaceRoster(
  members: readonly SettingsApiMemberSeed[],
  callerUserId: string,
  callerRole: string,
): WorkspaceRosterEntry[] {
  const listed = members.flatMap((person) =>
    person.status === 'active'
      ? rolesOf(person.role).map((role) => ({ userId: person.userId, role }))
      : [],
  );
  const callerListed = members.some((person) => person.userId === callerUserId);
  return callerListed
    ? listed
    : [...listed, ...rolesOf(callerRole).map((role) => ({ userId: callerUserId, role }))];
}

function memberAuthority(callerRole: string): WorkspaceMemberAuthority {
  const roles = rolesOf(callerRole);
  return {
    canManageMembers: roles.includes('owner') || roles.includes('admin'),
    canRemoveOwners: roles.includes('owner'),
  };
}

function memberRows(
  members: readonly SettingsApiMemberSeed[],
  actorUserId: string,
  callerRole: string,
  membershipChangeUnsettled: boolean,
): WorkspaceMember[] {
  const roster = workspaceRoster(members, actorUserId, callerRole);
  const authority = memberAuthority(callerRole);
  return members.map(
    ({ decisions, image, ownsAlone: _ownsAlone, createdAt, updatedAt, ...person }) => {
      const decided = workspaceMemberCapabilities({
        roster,
        actorUserId,
        userId: person.userId,
        authority,
        recordedRoles: rolesOf(person.role),
        seated: person.status === 'active',
        membershipChangeUnsettled,
      });
      return {
        user: {
          userId: person.userId,
          name: person.name,
          email: person.email,
          image: image ?? null,
        },
        status: person.status,
        removedAt: person.removedAt,
        role: highestWorkspaceRole(rolesOf(person.role)),
        createdAt: createdAt ?? FAKE_CREATED_AT,
        updatedAt: updatedAt === undefined ? FAKE_CREATED_AT : updatedAt,
        ...(decisions ?? decided),
      };
    },
  );
}

const WORKSPACE_CAPABILITY_PERMISSIONS = [
  'can_invite_members',
  'can_manage_members',
  'can_manage_billing',
  'can_update',
  'can_manage_company_domains',
  'can_delete',
  'can_create_brains',
  'can_view_admin',
] as const satisfies readonly WorkspacePermission[];

type WorkspaceGrantOverrides = Pick<
  SettingsApiWorkspaceSeed,
  | 'canInviteMembers'
  | 'canCreateBrains'
  | 'canDelete'
  | 'canManageMembers'
  | 'canViewAdmin'
  | 'brainLimitReached'
>;

function trialFor(
  trial: Workspace['trial'],
  planId: string,
  access: WorkspaceAccess,
): Workspace['trial'] {
  if (access.state !== 'full' || access.readOnlyAt === null) return trial;
  return { status: 'active', planId: trial?.planId ?? planId, endsAt: access.readOnlyAt };
}

function readOnlyOf(entry: Workspace): boolean {
  return workspaceAccessOf(entry).state === 'read_only';
}

function workspaceAnswer(
  workspace: Pick<Workspace, 'kind'> & { readonly readOnly: boolean },
  role: WorkspaceRole,
  companyDomainApproved: boolean,
  overrides: WorkspaceGrantOverrides = {},
  membership: 'applied' | 'pending' = 'applied',
  membershipChangeUnsettled = false,
) {
  const administers = role !== 'member';
  const memberInvites = memberInvitesOn(workspace.kind, companyDomainApproved);
  const held: Partial<Record<WorkspacePermission, boolean>> = {
    can_invite_members: overrides.canInviteMembers ?? (administers || memberInvites),
    can_manage_members: overrides.canManageMembers ?? administers,
    can_manage_billing: role === 'owner',
    can_update: administers,
    can_manage_company_domains: administers,
    can_delete: overrides.canDelete ?? role === 'owner',
    can_create_brains: overrides.canCreateBrains !== false,
    can_view_admin: overrides.canViewAdmin ?? administers,
  };
  const capabilities = workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceKind: workspace.kind,
      workspaceReadOnly: workspace.readOnly,
      callerEmailDomainApproved: overrides.canInviteMembers !== undefined || memberInvites,
      membershipChangeUnsettled,
      ...(overrides.brainLimitReached === true && {
        limits: { brainCount: { used: 1, maximum: 1 } },
      }),
      permissions:
        membership === 'pending'
          ? { membership }
          : {
              membership,
              granted: new Set(
                WORKSPACE_CAPABILITY_PERMISSIONS.filter((permission) => held[permission] === true),
              ),
            },
    }),
  ).capabilities;
  return { capabilities };
}

function workspaceCan(
  workspace: Workspace | undefined,
  action: WorkspaceCapabilityAction,
): boolean {
  return workspace !== undefined && can(readWorkspaceCapabilities(workspace.capabilities), action);
}

function withRole(
  entry: Workspace,
  role: WorkspaceRole,
  companyDomainApproved: boolean,
): Workspace {
  return {
    ...entry,
    role,
    capabilities: {
      ...entry.capabilities,
      ...workspaceAnswer(
        { kind: entry.kind, readOnly: readOnlyOf(entry) },
        role,
        companyDomainApproved,
      ).capabilities,
    },
  };
}

export function withWorkspaceAccess(entry: Workspace, access: WorkspaceAccess): Workspace {
  return withWorkspaceGrants(entry, {}, access);
}

export function withWorkspaceGrants(
  entry: Workspace,
  grants: WorkspaceGrantOverrides,
  access: WorkspaceAccess = workspaceAccessOf(entry),
): Workspace {
  const current = readWorkspaceCapabilities(entry.capabilities);
  const role = highestWorkspaceRole(parseWorkspaceRoles(entry.role)) ?? 'member';
  const brainLimitReached = blockedOnlyBy(whyNot(current, 'createBrains'), 'plan_limit');
  const wasReadOnly = readOnlyOf(entry);
  return {
    ...entry,
    trial: trialFor(entry.trial, entry.plan.id, access),
    capabilities: {
      ...entry.capabilities,
      ...workspaceAnswer(
        { kind: entry.kind, readOnly: access.state === 'read_only' },
        role,
        false,
        {
          canInviteMembers: can(current, 'inviteMembers'),
          canCreateBrains:
            !can(current, 'createBrains') && !wasReadOnly && !brainLimitReached ? false : undefined,
          brainLimitReached,
          canDelete: can(current, 'delete'),
          canManageMembers: can(current, 'manageMembers'),
          canViewAdmin: can(current, 'viewAdmin'),
          ...grants,
        },
      ).capabilities,
    },
  };
}

function workspaceEntry(
  seed: SettingsApiWorkspaceSeed,
  plans: readonly CatalogPlanSeed[],
): Workspace {
  const role = seed.role ?? 'owner';
  const kind = seed.kind ?? 'team';
  const access = seed.access ?? { state: 'full', readOnlyAt: null };
  const planned = seededPlan(
    seed.plan ?? { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
    plans,
    kind,
    offeredPlan(plans, kind, false)?.id ?? null,
  );
  return {
    id: seed.workspaceId,
    name: seed.name,
    alias: seed.alias,
    description: seed.description ?? '',
    role,
    kind,
    createdAt: seed.createdAt ?? FAKE_CREATED_AT,
    updatedAt: FAKE_CREATED_AT,
    ...planned,
    trial: trialFor(planned.trial, planned.plan.id, access),
    billing: seed.billing ?? null,
    capabilities: {
      ...workspaceAnswer(
        { kind, readOnly: access.state === 'read_only' },
        role,
        (seed.companyDomains ?? []).length > 0,
        seed,
      ).capabilities,
      leave: { allowed: role !== 'owner', reasons: role === 'owner' ? ['last_owner'] : [] },
    },
  };
}

function brainState(seed: SettingsApiBrainSeed): SettingsApiBrainState {
  return {
    brain: {
      id: seed.brainId,
      workspaceId: seed.workspaceId,
      name: seed.name,
      alias: seed.alias,
      description: seed.description ?? '',
      status: seed.status ?? 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      audience: seed.audience ?? 'team',
    },
    role: seed.role ?? 'editor',
    accountNamed: true,
    roleRevisions: new Map(),
    people: [...(seed.people ?? [])],
    usage: { usedBytes: 0, reservedBytes: 0, limitBytes: 100e9, warnAtBytes: 90e9, ...seed.usage },
    storedBytes: storedBytesOf(seed.storedBytes),
    lastOpenedAt: seed.lastOpenedAt ?? null,
    createdAt: seed.createdAt ?? FAKE_CREATED_AT,
    updatedAt: FAKE_CREATED_AT,
  };
}

function sentQuery(request: SettingsApiRequest): Record<string, string | string[]> {
  const search = new URL(request.url).searchParams;
  return Object.fromEntries(
    [...new Set(search.keys())].map((key) => {
      const [first, ...others] = search.getAll(key);
      return [key, first !== undefined && others.length === 0 ? first : [first, ...others]];
    }),
  );
}

function parsedBody(init: RequestInit): unknown {
  return typeof init.body === 'string' && init.body !== '' ? JSON.parse(init.body) : undefined;
}

function abortable(gate: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  if (!signal) return gate;
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    void gate.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

interface PendingHold {
  readonly phase: 'request' | 'answer';
  readonly gate: Promise<void>;
  readonly reach: (request: SettingsApiRequest) => void;
  readonly only: ((request: SettingsApiRequest) => boolean) | undefined;
}

function inputSchemaOf(operation: ContractOperation): StandardSchema {
  const procedure: ContractProcedure = ROUTES[operation].procedure;
  const [schema] = procedure['~orpc'].inputSchemas ?? [];
  if (schema === undefined) throw new Error(`${operation} declares no input schema`);
  return schema;
}

function memberEtagOf(state: SettingsApiBrainState, userId: string): string {
  return `"role-${state.roleRevisions.get(userId) ?? 1}"`;
}

function changeRoleRevision(state: SettingsApiBrainState, userId: string): void {
  state.roleRevisions.set(userId, (state.roleRevisions.get(userId) ?? 1) + 1);
}

function audienceEtag(state: SettingsApiBrainState): string {
  return `"${previewToken([
    state.brain.workspaceId,
    state.brain.audience,
    [...state.roleRevisions],
    inheritedMemberIds(state),
  ])}"`;
}

function savedAudience(state: SettingsApiBrainState) {
  const audience = state.brain.audience ?? 'team';
  return {
    brainId: state.brain.id,
    workspaceId: state.brain.workspaceId,
    audience,
    etag: audienceEtag(state),
    inheritedMembers:
      audience === 'team' ? inheritedMemberIds(state).map((userId) => ({ userId })) : [],
  };
}

function previewToken(parts: readonly unknown[]): string {
  let hash = 5381;
  for (const char of JSON.stringify(parts)) hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0;
  return `preview_${hash.toString(36)}`;
}

function setPersonRole(state: SettingsApiBrainState, userId: string, role: BrainRole | null): void {
  state.people = state.people.map((person) =>
    person.userId === userId ? { ...person, role } : person,
  );
}

function inheritedMemberIds(state: SettingsApiBrainState): string[] {
  return state.people
    .filter(
      (person) => person.role === null && person.workspaceIds.includes(state.brain.workspaceId),
    )
    .map((person) => person.userId);
}

export function installSettingsApi(options: SettingsApiOptions = {}): SettingsApiFake {
  installShellClients();
  const mint = createMint();
  const settingsByAccount = new Map<string, AccountSettingsState>();
  const holds = new Map<SettingsApiOperation, PendingHold[]>();
  const failures = new Map<SettingsApiOperation, SettingsApiFailure[]>();
  const replacedAnswers = new Map<SettingsApiOperation, unknown>();
  const standingFailures = new Map<
    SettingsApiOperation,
    { failure: SettingsApiFailure; only: ((request: SettingsApiRequest) => boolean) | undefined }
  >();
  const localBrain = options.localBrain && { ...options.localBrain };
  const sitePages = new Map(Object.entries(options.sitePages ?? {}));

  const accountState = (account: Me): AccountSettingsState => {
    const existing = settingsByAccount.get(account.userId);
    if (existing !== undefined) return existing;
    const store = memorySettingsStore(options.settings ?? {});
    const created: AccountSettingsState = {
      store,
      service: createSettingsService({ settings: ACCOUNT_SETTINGS, store }),
      themes: (options.themes ?? []).map((seed) => ({
        kind: 'theme',
        schemaVersion: 1,
        id: seed.id,
        etag: mint.themeEtag(account.userId, seed.id),
        scheme: { ...seed.scheme, author: seed.scheme.author ?? null },
        createdAt: FAKE_CREATED_AT,
        updatedAt: FAKE_CREATED_AT,
      })),
    };
    settingsByAccount.set(account.userId, created);
    return created;
  };

  const brainSettingsState = (brainId: string): SettingsApiBrainSettingsState => {
    const state = fake.brainSettings.get(brainId);
    if (state !== undefined) return state;
    const created: SettingsApiBrainSettingsState = { stored: {}, unreadable: null, misplaced: [] };
    fake.brainSettings.set(brainId, created);
    return created;
  };

  const brainSettingsStore = (state: SettingsApiBrainSettingsState): SettingsStore => ({
    load: async () =>
      state.unreadable === null
        ? { kind: 'stored', values: { ...state.stored }, misplaced: state.misplaced }
        : { kind: 'unreadable', unreadable: state.unreadable },
    apply: async (_names, decide) => {
      if (state.unreadable !== null) return { kind: 'unreadable', unreadable: state.unreadable };
      const toStore = decide(state.stored, state.misplaced);
      if (toStore === undefined) return { kind: 'unchanged' };
      const next: Record<string, unknown> = { ...state.stored, ...toStore.set };
      for (const name of toStore.reset) delete next[name];
      state.stored = next;
      const named = [...Object.keys(toStore.set), ...toStore.reset];
      state.misplaced = state.misplaced.filter((name) => !named.includes(name));
      return { kind: 'stored' };
    },
  });

  const brainSettingsService = (state: SettingsApiBrainSettingsState) =>
    createSettingsService({ settings: BRAIN_SETTINGS, store: brainSettingsStore(state) });

  const brainKnown = (brainId: string): boolean =>
    fake.brainSettings.has(brainId) || fake.brains.has(brainId);

  const trashKnown = (brainId: string): boolean =>
    fake.trash.has(brainId) || fake.brains.has(brainId);

  const workspaceReadOnly = (state: SettingsApiBrainState): boolean => {
    const entry = fake.workspaces.find((candidate) => candidate.id === state.brain.workspaceId);
    return entry !== undefined && readOnlyOf(entry);
  };

  const listedAccess = (state: SettingsApiBrainState) => {
    if (state.brain.status === 'pending') return brainCapabilities({ kind: 'setting_up' });
    if (state.brain.status === 'reopening') return brainCapabilities({ kind: 'reopening' });
    return brainCapabilities({
      kind: 'role',
      role: state.role,
      workspaceReadOnly: workspaceReadOnly(state),
    });
  };

  const brainActionRefused = (
    state: SettingsApiBrainState,
    actions: readonly BrainAction[],
    permission: BrainActionPermission,
  ): { readonly message: string; readonly data: unknown } | undefined => {
    const reasons = brainActionReasons(
      { kind: 'role', role: state.role, workspaceReadOnly: workspaceReadOnly(state) },
      actions,
    );
    if (reasons.length === 0) return undefined;
    return {
      message: blockedOnlyBy(reasons, 'workspace_read_only')
        ? workspaceReadOnlyMessage('project')
        : 'Project action is not permitted',
      data: brainPermissionRefusal({ permission, reasons }),
    };
  };

  const brainServerRefused = (
    brainId: string,
    permission: BrainActionPermission,
  ): { readonly message: string; readonly data: unknown } | undefined => {
    const state = fake.brains.get(brainId);
    if (state === undefined) return undefined;
    const reasons = brainPermissionReasons(
      { kind: 'role', role: state.role, workspaceReadOnly: workspaceReadOnly(state) },
      permission,
    );
    if (reasons.length === 0) return undefined;
    const refused = publicActionRefusalError(
      new BrainActionDeniedError('permission', { permission, reasons }),
    );
    return { message: refused.message, data: refused.data };
  };

  const mayEditBrain = (brainId: string): boolean =>
    brainServerRefused(brainId, 'can_edit') === undefined;

  const signedIn = (): Me => {
    if (fake.account === null) throw new Error('no session');
    return fake.account;
  };

  const invitationSender = () => {
    const { userId, name, email, image } = signedIn();
    return { userId, name, email, image: image ?? null };
  };

  const brainRoster = (state: SettingsApiBrainState) => {
    const account = signedIn();
    const holders = state.people.flatMap(({ userId, name, email, image, role }) =>
      role === null ? [] : [{ userId, name, email, image: image ?? null, role }],
    );
    return [
      ...(state.accountNamed
        ? [
            {
              userId: account.userId,
              name: account.name,
              email: account.email,
              image: account.image,
              role: state.role,
            },
          ]
        : []),
      ...holders,
    ];
  };

  const brainOwners = (state: SettingsApiBrainState): BrainOwner[] =>
    brainRoster(state)
      .filter(({ role }) => role === 'owner')
      .map(({ userId, name, image, email }) => ({ userId, name, image, email }))
      .toSorted((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));

  const brainAnswer = (state: SettingsApiBrainState, includeUsage: boolean): CloudBrain => ({
    ...state.brain,
    id: state.brain.id,
    kind: 'cloud',
    ...listedAccess(state),
    lastOpenedAt: state.lastOpenedAt,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    owners: brainOwners(state),
    ...(includeUsage ? { usage: brainUsage(state.storedBytes) } : {}),
  });

  const dropAccount = (state: SettingsApiBrainState): void => {
    if ((state.brain.audience ?? 'team') === 'restricted') {
      fake.brains.delete(state.brain.id);
      return;
    }
    state.accountNamed = false;
    state.role = 'editor';
  };

  const brain = (brainId: string): SettingsApiBrainState => {
    const state = fake.brains.get(brainId);
    if (state === undefined) throw new Error(`the settings fake has no project ${brainId}`);
    return state;
  };

  const workspaces = (options.workspaces ?? []).map((seed) =>
    workspaceEntry(seed, options.plans ?? OFFERED_PLANS),
  );
  const companyDomains = new Map<string, ApprovedCompanyDomain[]>(
    (options.workspaces ?? []).map((seed) => [
      seed.workspaceId,
      (seed.companyDomains ?? []).map((domain) => ({
        domain,
        approvedBy: SETTINGS_API_DOMAIN_APPROVER,
        approvedAt: '2026-10-01T00:00:00.000Z',
      })),
    ]),
  );
  const approvesCompanyAccess = (workspaceId: string): boolean =>
    (companyDomains.get(workspaceId) ?? []).length > 0;
  const memberSentInvitations = new Map(
    (options.workspaces ?? []).map(
      (seed) => [seed.workspaceId, new Set(seed.memberSentInvitationIds ?? [])] as const,
    ),
  );
  type TransferPreviewAnswer = PublicApiHandlerOutputs['brains']['transfers']['preview'];
  type TransferEffect = TransferPreviewAnswer['affected'][number];
  const TRANSFER_EFFECT_ORDER: readonly TransferEffect[] = [
    'keeps_role',
    'keeps_documents',
    'loses_access',
    'loses_workspace_access',
    'loses_documents',
  ];
  const transferEffectsOf = (
    state: SettingsApiBrainState,
    target: Workspace,
    audience: 'team' | 'restricted',
  ) => {
    const sourceId = state.brain.workspaceId;
    const openToSource = (state.brain.audience ?? 'team') === 'team';
    const participant = (person: SettingsApiBrainPerson, workspaceId: string) =>
      person.workspaceIds.includes(workspaceId) || (person.guestOf ?? []).includes(workspaceId);
    const keepsShares = (person: SettingsApiBrainPerson, workspaceId: string) =>
      person.workspaceIds.includes(workspaceId) ||
      ((person.guestOf ?? []).includes(workspaceId) && person.acceptedFileInvitation === true);
    return state.people.flatMap((person): [string, TransferEffect][] => {
      const inSource = person.workspaceIds.includes(sourceId);
      const inTarget = person.workspaceIds.includes(target.id);
      const hasRole = inSource && person.role !== null;
      const throughAudience = inSource && !hasRole && openToSource;
      const opensAfter = audience === 'team' && inTarget;
      const effects: TransferEffect[] = [];
      if (hasRole) effects.push(inTarget ? 'keeps_role' : 'loses_access');
      else if (throughAudience && !opensAfter) effects.push('loses_workspace_access');
      const shared = person.files !== undefined && participant(person, sourceId);
      if (shared && !(hasRole && inTarget) && !opensAfter) {
        if (keepsShares(person, target.id)) effects.unshift('keeps_documents');
        else if (!hasRole && !throughAudience) effects.push('loses_documents');
      }
      return effects.map((effect) => [person.userId, effect]);
    });
  };
  const transferPreviewOf = (
    state: SettingsApiBrainState,
    target: Workspace,
    requested: 'team' | 'restricted',
  ): TransferPreviewAnswer => {
    const audience = target.kind === 'personal' ? 'restricted' : requested;
    const effects = transferEffectsOf(state, target, audience);
    const present = new Set(effects.map(([, effect]) => effect));
    return {
      brainId: state.brain.id,
      workspaceId: target.id,
      audience,
      preview: previewToken([target.id, audience, effects, [...state.roleRevisions]]),
      affected: TRANSFER_EFFECT_ORDER.filter((effect) => present.has(effect)),
    };
  };
  const brainLimits = new Map(
    (options.workspaces ?? []).flatMap((seed) =>
      seed.brainLimit === undefined ? [] : [[seed.workspaceId, seed.brainLimit] as const],
    ),
  );

  const usageLimits = new Map(
    (options.workspaces ?? []).map((seed) => [seed.workspaceId, usageLimitsOf(seed)] as const),
  );
  const privateBrains: readonly SettingsApiPrivateBrainState[] = (options.privateBrains ?? []).map(
    (seed) => ({
      brainId: seed.brainId,
      workspaceId: seed.workspaceId,
      storedBytes: storedBytesOf(seed.storedBytes),
    }),
  );
  const usageUnavailable = new Set<string>();
  const membersChangeUnsettled = new Set(
    (options.workspaces ?? [])
      .filter((seed) => seed.membersChangeUnsettled === true)
      .map((seed) => seed.workspaceId),
  );
  const workspaceUsage = (workspaceId: string): WorkspaceUsage => {
    const stored = [
      ...[...fake.brains.values()]
        .filter((state) => state.brain.workspaceId === workspaceId)
        .map((state) => state.storedBytes),
      ...privateBrains
        .filter((brain) => brain.workspaceId === workspaceId)
        .map((brain) => brain.storedBytes),
    ];
    const limits = usageLimits.get(workspaceId) ?? usageLimitsOf();
    const used = {
      documentStorage: stored.reduce((sum, { text }) => sum + text, 0),
      assetStorage: stored.reduce((sum, { files }) => sum + files, 0),
      brainCount: stored.length,
    } satisfies MeasureRecord<WorkspaceMeasureId, number>;
    return mapMeasures(WORKSPACE_MEASURE_IDS, (id) => measured(id, used[id], limits[id]));
  };
  let pendingGrants: Workspace[] = [];
  let createdWorkspaces = 0;

  const storeBilling = (workspaceId: string, change: WorkspaceBillingChange): void => {
    if (!fake.workspaces.some((entry) => entry.id === workspaceId))
      throw new Error(`the settings fake has no workspace ${workspaceId}`);
    fake.workspaces = fake.workspaces.map((entry) =>
      entry.id === workspaceId
        ? {
            ...entry,
            ...(change.billing === undefined ? {} : { billing: change.billing }),
            ...(change.plan === undefined
              ? {}
              : seededPlan(change.plan, fake.plans, entry.kind, entry.basePlanId)),
          }
        : entry,
    );
  };

  const seededAccount = options.account === undefined ? SETTINGS_API_ACCOUNT : options.account;
  const fake: SettingsApiFake = {
    sessions: structuredClone(options.sessions ?? { items: [], nextCursor: null }),
    account: seededAccount,
    signIn: options.signIn ?? {
      name: seededAccount?.name ?? '',
      image: seededAccount?.image ?? null,
      customName: null,
    },
    workspaces,
    memberGrants: options.memberGrants ?? 'applied',
    invitationEmail: options.invitationEmail ?? 'sent',
    members: new Map(
      (options.workspaces ?? []).map((seed) => [seed.workspaceId, [...(seed.members ?? [])]]),
    ),
    invitations: new Map(
      (options.workspaces ?? []).map((seed) => [
        seed.workspaceId,
        (seed.invitations ?? []).map((invitation) => ({
          ...invitation,
          workspaceId: seed.workspaceId,
          updatedAt: invitation.createdAt,
          invitedBy: {
            userId: 'user-inviter',
            name: 'Ada Park',
            email: 'inviter@example.test',
            image: null,
          },
        })),
      ]),
    ),
    invitationsForYou: [...(options.invitationsForYou ?? [])],
    fileInvitationsForYou: [...(options.fileInvitationsForYou ?? [])],
    sharedFilePages: [...(options.sharedFilePages ?? [])],
    companyWorkspaces: [...(options.companyWorkspaces ?? [])],
    plans: [...(options.plans ?? OFFERED_PLANS)],
    trialOffers: [...(options.trialOffers ?? SIGN_UP_TRIALS)],
    sessionUrls: {
      checkout: 'https://checkout.stripe.com/c/pay/cs_test_settings_fake',
      portal: 'https://billing.stripe.com/p/session/test_settings_fake',
    },
    brains: new Map(
      (options.brains ?? []).map((seed) => [seed.brainId, brainState(seed)] as const),
    ),
    failedCreations: new Map(),
    brainReadGates: new Map(),
    trash: new Map(
      Object.entries(options.trash ?? {}).map(
        ([brainId, seed]) =>
          [
            brainId,
            {
              entries: [...seed.entries],
              retentionDays: seed.retentionDays ?? 7,
              restoredPaths: seed.restoredPaths ?? {},
              entriesEmptyLeaves: seed.entriesEmptyLeaves ?? 0,
            },
          ] as const,
      ),
    ),
    documentShares: new Map(
      Object.entries(options.documentShares ?? {}).map(
        ([brainId, shares]) => [brainId, [...shares]] as const,
      ),
    ),
    space: new Map(
      Object.entries(options.space ?? {}).map(
        ([brainId, seed]) =>
          [
            brainId,
            { space: seed.space, documents: [...seed.documents], assets: [...seed.assets] },
          ] as const,
      ),
    ),
    requests: [],
    violations: [],
    serverNow: () => Date.now(),
    accountSettings: async () => {
      const state = accountState(signedIn());
      const answer = await state.service.read({ canChange: true });
      const ids = [
        answer.settings['appearance.colorThemeLight'].value,
        answer.settings['appearance.colorThemeDark'].value,
      ];
      return { ...answer, savedThemesInUse: state.themes.filter(({ id }) => ids.includes(id)) };
    },
    changeAccountSettings: async (set = {}, reset = []) => {
      await accountState(signedIn()).store.apply([...Object.keys(set), ...reset], () => ({
        set,
        reset,
      }));
    },
    brainSettings: new Map(
      Object.entries(options.brainSettings ?? {}).map(
        ([brainId, seed]) =>
          [
            brainId,
            {
              stored: { ...seed.stored },
              unreadable: seed.unreadable ?? null,
              misplaced: seed.misplaced ?? [],
            },
          ] as const,
      ),
    ),
    changeBrainSettings: (brainId, { set = {}, reset = [] }) => {
      const state = brainSettingsState(brainId);
      const next: Record<string, unknown> = { ...state.stored, ...set };
      for (const name of reset) delete next[name];
      state.stored = next;
    },
    setBrainSettingsUnreadable: (brainId, unreadable) => {
      brainSettingsState(brainId).unreadable = unreadable;
    },
    setBrainRole: (brainId, role) => {
      brain(brainId).role = role;
    },
    setBilling: storeBilling,
    setUsageUnavailable: (workspaceId, unavailable) => {
      if (unavailable) usageUnavailable.add(workspaceId);
      else usageUnavailable.delete(workspaceId);
    },
    setMembersChangeUnsettled: (workspaceId, unsettled) => {
      if (unsettled) membersChangeUnsettled.add(workspaceId);
      else membersChangeUnsettled.delete(workspaceId);
    },
    setUsageLimits: (workspaceId, limits) => {
      const current = usageLimits.get(workspaceId) ?? usageLimitsOf();
      usageLimits.set(workspaceId, {
        documentStorage:
          limits.documentStorage === undefined ? current.documentStorage : limits.documentStorage,
        assetStorage:
          limits.assetStorage === undefined ? current.assetStorage : limits.assetStorage,
        brainCount: limits.brainCount === undefined ? current.brainCount : limits.brainCount,
      });
    },
    applyMemberGrants: () => {
      fake.workspaces = [...fake.workspaces, ...pendingGrants];
      pendingGrants = [];
    },
    hold: (operation, holdOptions = {}) => {
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const { promise: reached, resolve: reach } = Promise.withResolvers<SettingsApiRequest>();
      const queue = holds.get(operation) ?? [];
      queue.push({ phase: holdOptions.phase ?? 'answer', gate, reach, only: holdOptions.only });
      holds.set(operation, queue);
      return { reached, release };
    },
    replaceEveryAnswer: (operation, uncheckedBody) => {
      replacedAnswers.set(operation, uncheckedBody);
    },
    failNext: (operation, failure) => {
      const queue = failures.get(operation) ?? [];
      queue.push(failure);
      failures.set(operation, queue);
    },
    failEvery: (operation, failure, only) => {
      standingFailures.set(operation, { failure, only });
      return () => {
        standingFailures.delete(operation);
      };
    },
    uninstall: () => {
      routePublicApiRequests(window, (_scope, url, init, via) => (via ?? fetch)(url, init));
      if (globalThis.fetch === fetchStub) globalThis.fetch = previousFetch;
      const [violation] = fake.violations;
      if (violation !== undefined) throw violation;
    },
  };

  const memberManagedWorkspace = (workspaceId: string | undefined): Workspace | undefined =>
    fake.workspaces.find(
      (entry) =>
        (entry.id === workspaceId || entry.alias === workspaceId) && entry.role !== 'member',
    );

  const workspaceByRef = (workspaceId: string | undefined): Workspace | undefined =>
    fake.workspaces.find((entry) => entry.id === workspaceId || entry.alias === workspaceId);

  const rosterOf = (workspace: Workspace): WorkspaceRosterEntry[] =>
    workspaceRoster(fake.members.get(workspace.id) ?? [], signedIn().userId, workspace.role);

  const memberRowRefusal = (
    operation: 'workspaces.members.update' | 'workspaces.members.remove',
    workspace: Workspace,
    userId: string,
    change: MemberChange<WorkspaceRole>,
  ): Answer | undefined => {
    const person = (fake.members.get(workspace.id) ?? []).find(
      (candidate) => candidate.userId === userId,
    );
    const caller = {
      roster: rosterOf(workspace),
      actorUserId: signedIn().userId,
      authority: memberAuthority(workspace.role),
      membershipChangeUnsettled: membersChangeUnsettled.has(workspace.id),
    };
    const denial =
      person === undefined
        ? workspaceMemberCallerDenial(caller)
        : workspaceMemberChangeDenial(
            {
              ...caller,
              userId,
              recordedRoles: rolesOf(person.role),
              seated: person.status === 'active',
            },
            change,
          );
    if (denial === undefined)
      return person === undefined
        ? refusal(operation, 'NOT_FOUND', 'Workspace member not found')
        : undefined;
    const { reason } = denial;
    if (reason === 'membership_pending')
      return refusal(operation, 'SERVICE_UNAVAILABLE', 'Membership pending', { reason });
    if (change.action === 'remove' && reason === 'member_removed') return undefined;
    return refusal(operation, MEMBER_REFUSAL_CODES[reason], 'Member change refused', {
      reasons: [reason],
    });
  };

  const workspacePeople = (workspaceId: string): SettingsApiMemberSeed[] => {
    const account = signedIn();
    const roster = fake.members.get(workspaceId) ?? [];
    const unlisted = (userId: string) => !roster.some((member) => member.userId === userId);
    const seat = { status: 'active', removedAt: null } as const;
    const people = new Map<string, SettingsApiMemberSeed>(
      roster.map((member) => [member.userId, member]),
    );
    if (unlisted(account.userId))
      people.set(account.userId, {
        userId: account.userId,
        name: account.name,
        email: account.email,
        role: highestWorkspaceRole(rolesOf(workspaceByRef(workspaceId)?.role ?? null)) ?? 'member',
        ...seat,
      });
    for (const state of fake.brains.values())
      for (const { userId, name, email, workspaceIds } of state.people)
        if (workspaceIds.includes(workspaceId) && unlisted(userId))
          people.set(userId, { userId, name, email, role: 'member', ...seat });
    return [...people.values()];
  };

  const memberRowOf = (workspace: Workspace, userId: string): WorkspaceMember => {
    const row = workspaceMemberRows(workspace).find(
      (candidate) => candidate.user.userId === userId,
    );
    if (row === undefined) throw new Error(`No member row for ${userId}`);
    return row;
  };

  const workspaceMemberRows = (workspace: Workspace): WorkspaceMember[] =>
    memberRows(
      workspacePeople(workspace.id),
      fake.account?.userId ?? '',
      workspace.role,
      membersChangeUnsettled.has(workspace.id),
    );

  const workspaceDirectory = (workspaceId: string): WorkspaceMember['user'][] => {
    const workspace = workspaceByRef(workspaceId);
    return workspace === undefined
      ? []
      : workspaceMemberRows(workspace)
          .filter((person) => person.status !== 'removed')
          .map(({ user }) => user)
          .sort((a, b) => a.userId.localeCompare(b.userId));
  };

  const brainRoleOf = (state: SettingsApiBrainState, userId: string): BrainRole | null =>
    userId === signedIn().userId
      ? state.accountNamed
        ? state.role
        : null
      : (state.people.find((person) => person.userId === userId)?.role ?? null);

  const brainOwnerCount = (state: SettingsApiBrainState): number =>
    (state.accountNamed && state.role === 'owner' ? 1 : 0) +
    state.people.filter((person) => person.role === 'owner').length;

  const brainAssignments = (state: SettingsApiBrainState): BrainRoleAssignment[] => [
    ...(state.accountNamed ? [{ userId: signedIn().userId, role: state.role }] : []),
    ...state.people.flatMap(({ userId, role }) => (role === null ? [] : [{ userId, role }])),
  ];

  const memberMutationRefused = (state: SettingsApiBrainState, mutation: BrainRoleMutation) => {
    const current = brainAssignments(state);
    return brainActionRefused(
      state,
      brainRoleMutationActions(current, mutation),
      brainRoleMutationPermission(current, mutation),
    );
  };

  const assignBrainRoles = (
    state: SettingsApiBrainState,
    assignments: readonly { readonly userId: string; readonly role: BrainRole }[],
  ) => {
    const directory = workspaceDirectory(state.brain.workspaceId);
    for (const { userId, role } of assignments) {
      changeRoleRevision(state, userId);
      const existing = state.people.find((person) => person.userId === userId);
      if (existing !== undefined) {
        state.people = state.people.map((person) =>
          person.userId === userId ? { ...person, role } : person,
        );
        continue;
      }
      const entry = directory.find((person) => person.userId === userId);
      state.people = [
        ...state.people,
        {
          userId,
          name: entry?.name ?? userId,
          email: entry?.email ?? '',
          role,
          workspaceIds: [state.brain.workspaceId],
        },
      ];
    }
    return { brainId: state.brain.id };
  };

  const brainMemberRows = (state: SettingsApiBrainState, userIds: readonly string[]) => {
    const roster = brainRoster(state);
    return userIds.flatMap((userId) => {
      const member = roster.find((entry) => entry.userId === userId);
      if (member === undefined) return [];
      const { role, ...user } = member;
      return [
        {
          user,
          role,
          inheritedFrom: 'brain' as const,
          etag: memberEtagOf(state, userId),
          createdAt: FAKE_CREATED_AT,
          updatedAt: FAKE_CREATED_AT,
          ...brainMemberCapabilities({ callerRole: state.role, roster, member }),
        },
      ];
    });
  };

  const soleOwnedBrains = (workspace: Workspace): SoleOwnedBrain[] =>
    [...fake.brains.values()].flatMap((state) =>
      state.brain.workspaceId === workspace.id &&
      state.role === 'owner' &&
      !state.people.some((person) => person.role === 'owner')
        ? [{ brainId: state.brain.id, name: state.brain.name }]
        : [],
    );

  const leaveDecision = (workspace: Workspace) => {
    const decision = decideLeave({
      roster: rosterOf(workspace),
      userId: signedIn().userId,
      soleOwnedProjects: soleOwnedBrains(workspace),
    });
    if (decision.allowed) return { allowed: true };
    const { refusal } = decision;
    return {
      allowed: false,
      refusal: refusalData(
        refusal.reason === 'last_owner'
          ? { reason: 'last_owner' }
          : { reason: 'last_brain_owner', brains: [...refusal.brains] },
      ),
    };
  };

  const unsettledMembershipDecisions = (
    workspace: Workspace,
  ): Partial<Workspace['capabilities']> => {
    if (!membersChangeUnsettled.has(workspace.id)) return {};
    const role = highestWorkspaceRole(parseWorkspaceRoles(workspace.role)) ?? 'member';
    const unsettled = workspaceAnswer(
      { kind: workspace.kind, readOnly: readOnlyOf(workspace) },
      role,
      false,
      {},
      'applied',
      true,
    ).capabilities;
    return Object.fromEntries(
      Object.entries(unsettled).filter(([, decision]) =>
        decision.reasons.includes('membership_pending'),
      ),
    );
  };

  const listedWorkspace = (workspace: Workspace, includeUsage: boolean): PublicWorkspace => {
    const decision = leaveDecision(workspace);
    const { billing, ...publicWorkspace } = workspace;
    return {
      ...publicWorkspace,
      billing:
        billing === null || workspaceCan(workspace, 'manageBilling')
          ? billing
          : { status: billing.status, endsAt: billing.endsAt },
      capabilities: {
        ...workspace.capabilities,
        ...unsettledMembershipDecisions(workspace),
        leave: {
          allowed: decision.allowed,
          reasons: decision.refusal === undefined ? [] : [decision.refusal.reason],
        },
      },
      ...(includeUsage ? { usage: workspaceUsage(workspace.id) } : {}),
    };
  };

  const setMember = (
    workspace: Workspace,
    userId: string,
    change: (person: SettingsApiMemberSeed) => SettingsApiMemberSeed,
  ): void => {
    fake.members.set(
      workspace.id,
      (fake.members.get(workspace.id) ?? []).map((person) =>
        person.userId === userId ? change(person) : person,
      ),
    );
  };

  const companyAccessWorkspace = (
    operation:
      | 'workspaces.companyDomains.list'
      | 'workspaces.companyDomains.approve'
      | 'workspaces.companyDomains.remove',
    workspaceId: string | undefined,
  ): { readonly workspace: Workspace } | { readonly refused: Answer } => {
    const workspace = fake.workspaces.find(
      (entry) => entry.id === workspaceId || entry.alias === workspaceId,
    );
    if (workspace === undefined)
      return { refused: refusal(operation, 'NOT_FOUND', 'Workspace not found') };
    if (!workspaceCan(workspace, 'update'))
      return {
        refused: refusal(operation, 'FORBIDDEN', 'Workspace administrator access required'),
      };
    return { workspace };
  };

  const membershipAnswer = (
    entry: Workspace,
    role: WorkspaceRole,
    membershipState: SettingsApiMemberGrants,
  ): PublicWorkspace => {
    const listed = listedWorkspace(entry, false);
    if (membershipState === 'applied') return listed;
    return {
      ...listed,
      capabilities: {
        ...listed.capabilities,
        ...workspaceAnswer(
          { kind: entry.kind, readOnly: readOnlyOf(entry) },
          role,
          false,
          {},
          membershipState,
        ).capabilities,
      },
    };
  };

  const grantMembership = (entry: Workspace): SettingsApiMemberGrants => {
    if (fake.memberGrants === 'pending') pendingGrants = [...pendingGrants, entry];
    else fake.workspaces = [...fake.workspaces, entry];
    return fake.memberGrants;
  };

  const workspaceIdOf = (reference: string): string | undefined => {
    const known = [...fake.workspaces, ...pendingGrants];
    const exists =
      known.some((entry) => entry.id === reference) ||
      [...fake.brains.values()].some((state) => state.brain.workspaceId === reference);
    if (exists) return reference;
    const visible = [
      ...known.map(({ id, alias }) => ({ id, alias })),
      ...fake.companyWorkspaces.map(({ id, alias }) => ({ id, alias })),
      ...fake.invitationsForYou.flatMap((invitation) =>
        invitation.kind === 'workspace'
          ? [{ id: invitation.workspaceId, alias: invitation.workspaceAlias }]
          : [],
      ),
      ...fake.sharedFilePages
        .flat()
        .map(({ workspace }) => ({ id: workspace.workspaceId, alias: workspace.alias })),
    ];
    return visible.find((entry) => entry.alias === reference)?.id;
  };

  const brainIdOf = (workspaceReference: string, brainReference: string): string => {
    const workspaceId = workspaceIdOf(workspaceReference);
    if (workspaceId === undefined) return UNRESOLVED_BRAIN_ID;
    const inWorkspace = [...fake.brains.values()].filter(
      (state) => state.brain.workspaceId === workspaceId,
    );
    const brain =
      inWorkspace.find((state) => state.brain.id === brainReference) ??
      inWorkspace.find((state) => state.brain.alias === brainReference);
    return brain?.brain.id ?? UNRESOLVED_BRAIN_ID;
  };

  const canonicalParams = (
    url: URL,
    params: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> => {
    const scoped = WORKSPACE_BRAIN_PATH.exec(url.pathname)?.groups;
    if (scoped?.workspace === undefined || scoped.brain === undefined) return params;
    return {
      ...params,
      brainId: brainIdOf(decodeURIComponent(scoped.workspace), decodeURIComponent(scoped.brain)),
    };
  };

  const destinationBrain = (
    brainId: string | undefined,
    destination: string,
  ): SettingsApiBrainState | undefined => {
    const named =
      brainId === 'local' ? DESTINATION_BRAIN.exec(destination)?.groups?.brainId : brainId;
    return named === undefined ? undefined : fake.brains.get(decodeURIComponent(named));
  };

  const answerFor = async (
    operation: ContractOperation,
    params: Readonly<Record<string, string>>,
    body: unknown,
    destination: string,
    sent: SettingsApiRequest,
  ): Promise<Answer> => {
    if (fake.account === null) return refusal(operation, 'UNAUTHORIZED', 'Sign in to continue.');
    switch (operation) {
      case 'me.sessions.list': {
        const input = (await validated(inputSchemaOf(operation), params, `${operation} input`)) as {
          readonly limit: number;
          readonly cursor?: string;
        };
        const at = input.cursor === undefined ? 0 : Number(input.cursor);
        const end = at + input.limit;
        return ok({
          items: fake.sessions.items.slice(at, end),
          nextCursor: end < fake.sessions.items.length ? String(end) : null,
        });
      }
      case 'me.sessions.end': {
        const session = fake.sessions.items.find((item) => item.id === params.sessionId);
        if (session === undefined) return refusal(operation, 'NOT_FOUND', 'Session not found');
        if (session.current) return refusal(operation, 'CURRENT_SESSION', 'Sign out instead');
        fake.sessions.items = fake.sessions.items.filter((item) => item !== session);
        return ok(session);
      }
      case 'me.get':
        return ok(signedIn());
      case 'me.deletion.reactivate': {
        const account = signedIn();
        if (account.deactivatedAt === null)
          return refusal(operation, 'ACCOUNT_ACTIVE', 'This account is not deleted.');
        const active = { ...account, deactivatedAt: null };
        fake.account = active;
        return ok({ ...active, leftWorkspaces: [...(options.leftWorkspaces ?? [])] });
      }
      case 'me.settings.get':
        return ok(await fake.accountSettings());
      case 'me.brains.markOpened': {
        const state = fake.brains.get(decodeURIComponent(params.brainId ?? ''));
        if (state?.brain.status !== 'ready')
          return refusal(operation, 'NOT_FOUND', 'Brain not found');
        const at = new Date(fake.serverNow()).toISOString();
        if (state.lastOpenedAt === null || state.lastOpenedAt < at) state.lastOpenedAt = at;
        return ok({ brainId: state.brain.id, lastOpenedAt: state.lastOpenedAt });
      }
      case 'me.settings.themes.list':
        return ok({ items: accountState(signedIn()).themes, unusable: [], nextCursor: null });
      case 'me.settings.themes.create': {
        const input = (await validated(
          inputSchemaOf(operation),
          body,
          `${operation} input`,
        )) as PublicApiInputs['me']['settings']['themes']['create'];
        const account = signedIn();
        const state = accountState(account);
        const derived = deriveSavedThemeName(input.name ?? input.scheme.name);
        if (!derived.ok || state.themes.some((theme) => theme.id === derived.id))
          return refusal(operation, 'NAME_TAKEN', 'A theme with this name already exists');
        const createdAt = new Date().toISOString();
        const theme: SavedTheme = {
          kind: 'theme',
          schemaVersion: input.schemaVersion,
          id: derived.id,
          etag: mint.themeEtag(account.userId, derived.id),
          scheme: savedThemeSchemeAnswer(
            SavedThemeSchemeWriteSchema.parse({ ...input.scheme, name: derived.name }),
          ),
          createdAt,
          updatedAt: createdAt,
        };
        state.themes.push(theme);
        return ok(theme);
      }
      case 'me.settings.themes.update': {
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), themeId: params.themeId },
          `${operation} input`,
        )) as PublicApiInputs['me']['settings']['themes']['update'];
        const account = signedIn();
        const state = accountState(account);
        const index = state.themes.findIndex((theme) => theme.id === input.themeId);
        const current = state.themes[index];
        if (current === undefined) return refusal(operation, 'NOT_FOUND', 'Theme not found');
        if (current.etag !== input.ifMatch)
          return refusal(operation, 'PRECONDITION_FAILED', 'Theme changed; read it again.', {
            etag: current.etag,
          });
        const updated: SavedTheme = {
          ...current,
          etag: mint.themeEtag(account.userId, current.id),
          scheme: savedThemeSchemeAnswer(SavedThemeSchemeWriteSchema.parse(input.scheme)),
          updatedAt: new Date().toISOString(),
        };
        state.themes[index] = updated;
        return ok(updated);
      }
      case 'me.settings.themes.delete': {
        const input = (await validated(
          inputSchemaOf(operation),
          {
            params: { themeId: params.themeId },
            query: sentQuery(sent),
            body: sent.init.body ?? undefined,
          },
          `${operation} input`,
        )) as PublicApiInputs['me']['settings']['themes']['delete'];
        const state = accountState(signedIn());
        const index = state.themes.findIndex((theme) => theme.id === input.params.themeId);
        const current = state.themes[index];
        if (current === undefined) return refusal(operation, 'NOT_FOUND', 'Theme not found');
        if (current.etag !== input.query.ifMatch)
          return refusal(operation, 'PRECONDITION_FAILED', 'Theme changed; read it again.', {
            etag: current.etag,
          });
        state.themes.splice(index, 1);
        return ok(current);
      }
      case 'me.update': {
        const input = (await validated(
          inputSchemaOf(operation),
          body,
          `${operation} input`,
        )) as PublicApiInputs['me']['update'];
        const account = signedIn();
        if (input.name !== undefined) {
          const decided = decideCustomName(input.name, fake.signIn.name);
          if (decided.kind === 'too_long')
            return refusal(operation, 'NAME_TOO_LONG', 'Choose a shorter name.');
          if (decided.kind === 'invalid')
            return refusal(operation, 'BAD_REQUEST', 'Choose a valid name.');
          fake.signIn = { ...fake.signIn, customName: decided.customName };
          fake.account = { ...account, name: decided.customName ?? fake.signIn.name };
        }
        if (input.imageSource !== undefined) {
          const current = signedIn();
          const { image } = fake.signIn;
          fake.account = {
            ...current,
            imageSource: image === null ? null : input.imageSource,
            image: input.imageSource === 'default' ? null : image,
          };
        }
        return ok(signedIn());
      }
      case 'me.settings.update': {
        const input = await validated(inputSchemaOf(operation), body, `${operation} input`);
        const outcome = await accountState(signedIn()).service.change(input);
        if (outcome.kind === 'stored' || outcome.kind === 'unchanged')
          return ok(await fake.accountSettings());
        if (outcome.kind === 'invalid')
          return refusal(operation, 'BAD_REQUEST', 'Invalid settings change');
        return refusal(operation, 'SETTINGS_UNREADABLE', outcome.unreadable.message);
      }
      case 'me.joinableWorkspaces.list': {
        const input = (await validated(inputSchemaOf(operation), params, `${operation} input`)) as {
          readonly limit: number;
          readonly cursor?: string;
        };
        const rows = fake.companyWorkspaces
          .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .filter((row) => input.cursor === undefined || row.id > input.cursor);
        const page = rows.slice(0, input.limit);
        return ok({
          items: page,
          nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
        });
      }
      case 'me.invitations.list': {
        const input = (await validated(inputSchemaOf(operation), params, `${operation} input`)) as {
          readonly kind?: string;
          readonly limit: number;
          readonly cursor?: string;
          readonly includeTotalCount: boolean;
        };
        const matching =
          input.kind === 'document'
            ? fake.fileInvitationsForYou
            : input.kind === 'all'
              ? [...fake.invitationsForYou, ...fake.fileInvitationsForYou].sort(
                  (a, b) =>
                    Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id),
                )
              : fake.invitationsForYou;
        const start = Number(input.cursor ?? '0');
        const end = start + input.limit;
        return ok({
          items: matching.slice(start, end),
          nextCursor: end < matching.length ? String(end) : null,
          ...(input.includeTotalCount ? { totalCount: matching.length } : {}),
        });
      }
      case 'me.sharedDocuments.list': {
        const at = Number(params.cursor ?? '0');
        return ok({
          items: fake.sharedFilePages[at] ?? [],
          nextCursor: at + 1 < fake.sharedFilePages.length ? String(at + 1) : null,
        });
      }
      case 'me.invitations.accept':
      case 'me.invitations.decline': {
        const fileInvitation = fake.fileInvitationsForYou.find(
          (candidate) => candidate.id === params.invitationId,
        );
        if (fileInvitation !== undefined) {
          if (operation === 'me.invitations.decline')
            return refusal(
              operation,
              'DOCUMENT_INVITATION_DECLINE_UNSUPPORTED',
              'Document invitations cannot be declined',
            );
          fake.fileInvitationsForYou = fake.fileInvitationsForYou.filter(
            (candidate) => candidate.id !== fileInvitation.id,
          );
          return ok({
            ...fileInvitation,
            status: 'accepted',
            acceptedByYou: true,
            url: new URL(
              cloudPageAddress(
                options.fileInvitationBrainPath ?? '/shared/brain',
                documentLinkHash(storedDocumentPath(fileInvitation.path)),
              ),
              'https://cloud.example.test',
            ).href,
          });
        }
        const invitation = fake.invitationsForYou.find(
          (candidate) => candidate.id === params.invitationId,
        );
        if (invitation === undefined)
          return refusal(operation, 'NOT_FOUND', 'Invitation not found');
        fake.invitationsForYou = fake.invitationsForYou.filter(
          (candidate) => candidate.id !== invitation.id,
        );
        const answered = {
          kind: 'workspace',
          id: invitation.id,
          workspaceId: invitation.workspaceId,
          workspaceAlias: invitation.workspaceAlias,
          workspaceName: invitation.workspaceName,
          email: signedIn().email,
          role: invitation.role,
          invitedBy: invitation.invitedBy,
          createdAt: invitation.createdAt,
          expiresAt: invitation.expiresAt,
          brains: invitation.brains,
        } as const;
        if (operation === 'me.invitations.decline')
          return ok({
            ...answered,
            status: 'declined',
            member: invitation.member,
            acceptedByYou: false,
          });
        fake.companyWorkspaces = fake.companyWorkspaces.filter(
          (candidate) => candidate.id !== invitation.workspaceId,
        );
        if (!invitation.member)
          fake.workspaces = [
            ...fake.workspaces,
            workspaceEntry(
              {
                workspaceId: invitation.workspaceId,
                name: invitation.workspaceName,
                alias: invitation.workspaceName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                role: invitation.role,
              },
              fake.plans,
            ),
          ];
        return ok({ ...answered, status: 'accepted', member: true, acceptedByYou: true });
      }
      case 'workspaces.list': {
        const input = (await validated(
          inputSchemaOf(operation),
          params,
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['list'];
        if (
          input.includeUsage === true &&
          fake.workspaces.some((entry) => usageUnavailable.has(entry.id))
        )
          return billingUnreadable();
        const oldestFirst = fake.workspaces.map((entry) =>
          listedWorkspace(entry, input.includeUsage === true),
        );
        return ok({
          items: input.sortOrder === 'desc' ? oldestFirst.toReversed() : oldestFirst,
          nextCursor: null,
        });
      }
      case 'workspaces.get': {
        const input = (await validated(
          inputSchemaOf(operation),
          params,
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['get'];
        const workspace = fake.workspaces.find(
          (entry) => entry.id === input.workspaceId || entry.alias === input.workspaceId,
        );
        if (workspace === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        if (input.includeUsage === true && usageUnavailable.has(workspace.id))
          return billingUnreadable();
        return ok(listedWorkspace(workspace, input.includeUsage === true));
      }
      case 'workspaces.create': {
        const { body: input, query } = (await validated(
          inputSchemaOf(operation),
          { query: sentQuery(sent), body },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['create'];
        createdWorkspaces += 1;
        const name = input.kind === 'team' ? input.name : signedIn().name;
        const sold = fake.plans.find(
          (plan) => plan.workspaceKind === input.kind && plan.paid && plan.offered !== false,
        );
        if (sold === undefined) throw new Error(`The fake offers no paid ${input.kind} plan`);
        const trialEnd =
          fake.trialOffers.find((offer) => offer.workspaceKind === input.kind)?.endsAt ?? null;
        const entry = workspaceEntry(
          {
            workspaceId: `ws_created_${createdWorkspaces}`,
            name,
            alias: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${createdWorkspaces}`,
            kind: input.kind,
            plan: {
              id: sold.id,
              name: sold.name,
              trial:
                trialEnd !== null && fake.serverNow() < Date.parse(trialEnd)
                  ? { status: 'active', endsAt: trialEnd }
                  : null,
            },
          },
          fake.plans,
        );
        const membershipState = grantMembership(entry);
        const usage = query?.includeUsage === true ? { usage: workspaceUsage(entry.id) } : {};
        return ok({
          workspace: { ...membershipAnswer(entry, 'owner', membershipState), ...usage },
          membershipState,
        });
      }
      case 'workspaces.join': {
        const joinable = fake.companyWorkspaces.find(
          (candidate) => candidate.id === params.workspaceId,
        );
        if (joinable === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        fake.companyWorkspaces = fake.companyWorkspaces.filter(
          (candidate) => candidate.id !== joinable.id,
        );
        const entry = workspaceEntry(
          {
            workspaceId: joinable.id,
            name: joinable.name,
            alias: joinable.alias,
            role: 'member',
          },
          fake.plans,
        );
        const membershipState = grantMembership(entry);
        return ok({
          workspace: membershipAnswer(entry, 'member', membershipState),
          membershipState,
        });
      }
      case 'workspaces.delete': {
        const input = (await validated(
          inputSchemaOf(operation),
          {
            params: { workspaceId: params.workspaceId },
            query: sentQuery(sent),
            body: sent.init.body ?? undefined,
          },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['delete'];
        const workspace = fake.workspaces.find((entry) => entry.id === input.params.workspaceId);
        if (workspace === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        if (workspace.role !== 'owner')
          return refusal(operation, 'FORBIDDEN', 'Workspace owner access required');
        if (workspace.name !== input.query.confirmation)
          return refusal(operation, 'BAD_REQUEST', 'Workspace name does not match');
        fake.workspaces = fake.workspaces.filter((entry) => entry !== workspace);
        for (const [id, state] of fake.brains)
          if (state.brain.workspaceId === workspace.id) fake.brains.delete(id);
        return ok({
          workspaceId: workspace.id,
          requestedAt: new Date().toISOString(),
        });
      }
      case 'workspaces.update': {
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), workspaceId: params.workspaceId },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['update'];
        const workspace = fake.workspaces.find(
          (entry) => entry.id === input.workspaceId || entry.alias === input.workspaceId,
        );
        if (workspace === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        if (!workspaceCan(workspace, 'update'))
          return refusal(operation, 'FORBIDDEN', 'Workspace administrator access required');
        const updated: Workspace = {
          ...workspace,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.description === undefined ? {} : { description: input.description }),
          updatedAt: new Date().toISOString(),
        };
        fake.workspaces = fake.workspaces.map((entry) => (entry === workspace ? updated : entry));
        return ok(listedWorkspace(updated, false));
      }
      case 'workspaces.members.list': {
        const workspace = workspaceByRef(params.workspaceId);
        if (workspace === undefined) return workspaceHidden();
        const status = params.status ?? 'active';
        if (status !== 'active' && !workspaceCan(workspace, 'viewAdmin'))
          return refusal(operation, 'FORBIDDEN', 'Workspace administrator access required');
        return ok({
          items: workspaceMemberRows(workspace).filter(
            (person) => status === 'all' || person.status === status,
          ),
          nextCursor: null,
        });
      }
      case 'workspaces.members.get': {
        const workspace = workspaceByRef(params.workspaceId);
        if (workspace === undefined) return workspaceHidden();
        const row = workspaceMemberRows(workspace).find(
          (candidate) => candidate.user.userId === params.userId,
        );
        if (row === undefined)
          return refusal(operation, 'NOT_FOUND', 'Person not found', { resource: 'member' });
        return ok(row);
      }
      case 'workspaces.members.update': {
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), workspaceId: params.workspaceId, userId: params.userId },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['members']['update'];
        const workspace = workspaceByRef(input.workspaceId);
        if (workspace === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        const refused = memberRowRefusal(operation, workspace, input.userId, {
          action: 'changeRole',
          role: input.role,
        });
        if (refused !== undefined) return refused;
        if (
          !holdsOnlyWorkspaceRole({ roster: rosterOf(workspace), userId: input.userId }, input.role)
        ) {
          setMember(workspace, input.userId, (person) => ({ ...person, role: input.role }));
          if (input.userId === signedIn().userId)
            fake.workspaces = fake.workspaces.map((entry) =>
              entry === workspace
                ? withRole(entry, input.role, approvesCompanyAccess(entry.id))
                : entry,
            );
        }
        return ok(memberRowOf(workspaceByRef(input.workspaceId) ?? workspace, input.userId));
      }
      case 'workspaces.members.remove': {
        const workspace = workspaceByRef(params.workspaceId);
        if (workspace === undefined) return workspaceHidden();
        const refused = memberRowRefusal(operation, workspace, params.userId ?? '', {
          action: 'remove',
        });
        if (refused !== undefined) return refused;
        const person = (fake.members.get(workspace.id) ?? []).find(
          (candidate) => candidate.userId === params.userId,
        );
        if (person === undefined)
          return refusal(operation, 'NOT_FOUND', 'Workspace member not found');
        if (person.status === 'removed')
          return ok({ ...memberRowOf(workspace, person.userId), takenOverBrains: [] });
        const takeOver = decideSoleOwnedBrains({
          soleOwned: person.ownsAlone ?? [],
          canRemoveOwners: memberAuthority(workspace.role).canRemoveOwners,
        });
        if (takeOver.kind === 'refused')
          return refusal(
            operation,
            'SOLE_BRAIN_OWNER',
            'Nobody was removed. This person is the only Owner of brains in this workspace. A workspace owner can remove them and become an Owner of each.',
            { brainCount: takeOver.refusal.brainCount },
          );
        setMember(workspace, person.userId, (current) => ({
          ...current,
          status: 'removed',
          removedAt: new Date().toISOString(),
          ownsAlone: [],
        }));
        fake.invitations.set(
          workspace.id,
          (fake.invitations.get(workspace.id) ?? []).map((invitation) =>
            invitation.status === 'pending' &&
            invitation.email.toLowerCase() === person.email.toLowerCase()
              ? {
                  ...invitation,
                  status: 'canceled',
                  updatedAt: new Date(fake.serverNow()).toISOString(),
                }
              : invitation,
          ),
        );
        return ok({
          ...memberRowOf(workspace, person.userId),
          takenOverBrains: [...takeOver.brains],
        });
      }
      case 'workspaces.leave': {
        const workspace = workspaceByRef(params.workspaceId);
        if (workspace === undefined) return workspaceHidden();
        const decision = leaveDecision(workspace);
        if (!decision.allowed)
          return decision.refusal?.reason === 'last_brain_owner'
            ? refusal(operation, 'LAST_BRAIN_OWNER', 'You cannot leave this workspace yet', {
                brains: decision.refusal.brains,
              })
            : refusal(operation, 'LAST_OWNER', 'You cannot leave this workspace yet');
        setMember(workspace, signedIn().userId, (person) => ({
          ...person,
          status: 'removed',
          removedAt: new Date().toISOString(),
        }));
        fake.workspaces = fake.workspaces.filter((entry) => entry !== workspace);
        return ok({ workspaceId: workspace.id });
      }
      case 'workspaces.invitations.list': {
        if (params.brainId !== undefined && params.sender === undefined) {
          const state = fake.brains.get(params.brainId);
          if (
            state === undefined ||
            workspaceByRef(params.workspaceId)?.id !== state.brain.workspaceId
          )
            return refusal(operation, 'NOT_FOUND', 'Project not found');
          const shareRefused = brainServerRefused(state.brain.id, 'can_share');
          if (shareRefused !== undefined)
            return refusal(operation, 'FORBIDDEN', shareRefused.message, shareRefused.data);
          const brainId = state.brain.id;
          return ok({
            items: (fake.invitations.get(state.brain.workspaceId) ?? [])
              .flatMap((invitation) => {
                if (invitation.kind !== 'workspace') return [];
                const selected = invitation.brains.filter((brain) => brain.brainId === brainId);
                if (selected.length === 0) return [];
                const status =
                  invitation.status === 'pending' &&
                  Date.parse(invitation.expiresAt) <= fake.serverNow()
                    ? 'expired'
                    : invitation.status;
                return params.status === undefined || params.status === status
                  ? [
                      {
                        ...invitation,
                        status,
                        brains: selected,
                      },
                    ]
                  : [];
              })
              .toSorted((left, right) => (left.id < right.id ? -1 : 1)),
            nextCursor: null,
          });
        }
        if (params.sender === 'me') {
          const workspace = workspaceByRef(params.workspaceId);
          if (workspace === undefined) return workspaceHidden();
          const sender = signedIn().userId;
          return ok({
            items: (fake.invitations.get(workspace.id) ?? [])
              .filter(
                (invitation) =>
                  invitation.invitedBy.userId === sender &&
                  (params.status !== 'pending' ||
                    (invitation.status === 'pending' &&
                      Date.parse(invitation.expiresAt) > fake.serverNow())),
              )
              .toSorted((left, right) => (left.id < right.id ? -1 : 1)),
            nextCursor: null,
          });
        }
        const workspace = memberManagedWorkspace(params.workspaceId);
        if (workspace === undefined)
          return refusal(operation, 'FORBIDDEN', 'Workspace administrator access required');
        return ok({
          items: (fake.invitations.get(workspace.id) ?? []).toSorted((left, right) =>
            left.id < right.id ? -1 : 1,
          ),
          nextCursor: null,
        });
      }
      case 'workspaces.invitations.create': {
        const workspace = fake.workspaces.find((entry) => entry.id === params.workspaceId);
        if (workspace === undefined) return workspaceHidden();
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), workspaceId: params.workspaceId },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['invitations']['create'];
        if (input.kind === 'document')
          throw new Error('the settings fake serves workspace invitations');
        const [leading, ...rest] = whyNot(
          readWorkspaceCapabilities(workspace.capabilities),
          input.role === 'admin' ? 'manageMembers' : 'inviteMembers',
        );
        if (leading === 'team_workspace_required' || leading === 'company_domain_required')
          return leading === 'team_workspace_required'
            ? refusal(
                operation,
                'TEAM_WORKSPACE_REQUIRED',
                'Personal workspaces cannot have other members or use company access',
                { reasons: [leading, ...rest] },
              )
            : refusal(
                operation,
                'COMPANY_DOMAIN_REQUIRED',
                'Members can invite people only while their own email is at an approved company domain of the workspace',
                { reasons: [leading, ...rest] },
              );
        if (leading !== undefined)
          return refusal(operation, 'FORBIDDEN', 'Workspace administrator access required');
        const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();
        if (
          !workspaceCan(workspace, 'manageMembers') &&
          domainOf(input.email) !== domainOf(signedIn().email)
        )
          return refusal(
            operation,
            'OUTSIDE_COMPANY_DOMAINS',
            'Members can invite only people at their own email domain',
          );
        const invitations = fake.invitations.get(workspace.id) ?? [];
        const pending = invitations.find(
          (candidate) =>
            candidate.status === 'pending' &&
            candidate.email.toLowerCase() === input.email.toLowerCase(),
        );
        if (pending !== undefined)
          return refusal(
            operation,
            'ALREADY_INVITED',
            'An invitation to this address is pending',
            memberManagedWorkspace(workspace.id) === undefined
              ? undefined
              : { invitationId: pending.id },
          );
        const invitationId = `inv_fake_${invitations.length + 1}`;
        const createdAt = new Date(fake.serverNow()).toISOString();
        const expiresAt = new Date(
          Date.parse(createdAt) + INVITATION_LIFETIME_DAYS * 86_400_000,
        ).toISOString();
        const invitation: WorkspaceInvitation = {
          kind: 'workspace',
          id: invitationId,
          workspaceId: workspace.id,
          email: input.email,
          role: input.role ?? 'member',
          invitedBy: invitationSender(),
          status: 'pending',
          createdAt,
          updatedAt: createdAt,
          expiresAt,
          brains: [...(input.brains ?? [])],
        };
        fake.invitations.set(workspace.id, [...invitations, invitation]);
        return ok({
          ...invitation,
          invitationUrl: `https://cloud.test/invitations/${invitationId}`,
          emailDelivery: fake.invitationEmail,
        });
      }
      case 'workspaces.invitations.resend':
      case 'workspaces.invitations.delete': {
        const [workspaceId, invitations] = [...fake.invitations].find(([, stored]) =>
          stored.some(
            (candidate) => candidate.kind === 'workspace' && candidate.id === params.invitationId,
          ),
        ) ?? [undefined, []];
        const found = invitations.find(
          (candidate) => candidate.kind === 'workspace' && candidate.id === params.invitationId,
        );
        if (
          workspaceId === undefined ||
          found === undefined ||
          found.kind !== 'workspace' ||
          workspaceByRef(params.workspaceId)?.id !== workspaceId
        )
          return refusal(operation, 'NOT_FOUND', 'Invitation not found');
        const cancelsOwn =
          operation === 'workspaces.invitations.delete' &&
          found.invitedBy.userId === signedIn().userId;
        const workspace =
          memberManagedWorkspace(workspaceId) ??
          (cancelsOwn ? workspaceByRef(workspaceId) : undefined);
        if (workspace === undefined)
          return refusal(operation, 'FORBIDDEN', 'Workspace administrator access required');
        const settled =
          operation === 'workspaces.invitations.delete'
            ? !['pending', 'expired', 'canceled'].includes(found.status)
            : !['pending', 'expired'].includes(found.status);
        if (settled && operation === 'workspaces.invitations.delete')
          return refusal(
            operation,
            'INVITATION_ANSWERED',
            'Invitation was already accepted or declined; list the invitations again to see its current state',
          );
        if (settled) return refusal(operation, 'INVITATION_UNUSABLE', 'Invitation is not pending');
        if (operation === 'workspaces.invitations.delete') {
          const canceled = {
            ...found,
            status: 'canceled',
            updatedAt: new Date(fake.serverNow()).toISOString(),
          };
          fake.invitations.set(
            workspace.id,
            invitations.map((candidate) => (candidate === found ? canceled : candidate)),
          );
          return ok(canceled);
        }
        const expiresAt = new Date(
          fake.serverNow() + INVITATION_LIFETIME_DAYS * 86_400_000,
        ).toISOString();
        const resent = {
          ...found,
          status: 'pending',
          updatedAt: new Date(fake.serverNow()).toISOString(),
          expiresAt,
          invitedBy: invitationSender(),
        };
        fake.invitations.set(
          workspace.id,
          invitations.map((candidate) => (candidate === found ? resent : candidate)),
        );
        return ok({
          ...resent,
          invitationUrl: `https://cloud.test/invitations/${found.id}`,
          emailDelivery: fake.invitationEmail,
        });
      }
      case 'workspaces.companyDomains.list': {
        const found = companyAccessWorkspace(operation, params.workspaceId);
        if ('refused' in found) return found.refused;
        const { workspace } = found;
        return ok({
          items: [...(companyDomains.get(workspace.id) ?? [])].sort((a, b) =>
            a.domain.localeCompare(b.domain),
          ),
          nextCursor: null,
        });
      }
      case 'workspaces.companyDomains.approve': {
        const input = (await validated(
          inputSchemaOf(operation),
          { workspaceId: params.workspaceId, domain: params.domain },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['companyDomains']['approve'];
        const found = companyAccessWorkspace(operation, input.workspaceId);
        if ('refused' in found) return found.refused;
        const { workspace } = found;
        if (workspace.kind === 'personal')
          return refusal(
            operation,
            'TEAM_WORKSPACE_REQUIRED',
            'Personal workspaces cannot have other members or use company access',
            { reasons: ['team_workspace_required'] },
          );
        const account = signedIn();
        const reason =
          account.email.split('@')[1] !== input.domain
            ? 'not_your_email_domain'
            : isEducationDomain(input.domain)
              ? 'school_domain'
              : account.companyDomain !== input.domain
                ? 'domain_not_proven'
                : null;
        if (reason !== null)
          return refusal(operation, 'COMPANY_DOMAIN_REFUSED', 'The domain cannot be approved', {
            domainRefusal: reason,
          });
        const approvals = companyDomains.get(workspace.id) ?? [];
        const existing = approvals.find((row) => row.domain === input.domain);
        if (existing !== undefined) return ok(existing);
        const approval: ApprovedCompanyDomain = {
          domain: input.domain,
          approvedBy: {
            userId: account.userId,
            name: account.name,
            image: account.image,
            email: account.email,
          },
          approvedAt: new Date().toISOString(),
        };
        companyDomains.set(workspace.id, [...approvals, approval]);
        return ok(approval);
      }
      case 'workspaces.companyDomains.remove': {
        const input = (await validated(
          inputSchemaOf(operation),
          { workspaceId: params.workspaceId, domain: params.domain },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['companyDomains']['remove'];
        const found = companyAccessWorkspace(operation, input.workspaceId);
        if ('refused' in found) return found.refused;
        const { workspace } = found;
        const approvals = companyDomains.get(workspace.id) ?? [];
        const removed = approvals.find((row) => row.domain === input.domain);
        if (removed === undefined)
          return refusal(operation, 'NOT_FOUND', 'Company domain not found');
        const remaining = approvals.filter((row) => row !== removed);
        companyDomains.set(workspace.id, remaining);
        if (workspace.kind === 'team') {
          const sentByMembers = memberSentInvitations.get(workspace.id) ?? new Set();
          const cancels = (email: string) =>
            remaining.length === 0 || email.endsWith(`@${input.domain}`);
          fake.invitations.set(
            workspace.id,
            (fake.invitations.get(workspace.id) ?? []).map((invitation) =>
              sentByMembers.has(invitation.id) &&
              invitation.status === 'pending' &&
              cancels(invitation.email)
                ? {
                    ...invitation,
                    status: 'canceled',
                    updatedAt: new Date(fake.serverNow()).toISOString(),
                  }
                : invitation,
            ),
          );
        }
        return ok(removed);
      }
      case 'plans.list': {
        const input = (await validated(
          inputSchemaOf(operation),
          params,
          `${operation} input`,
        )) as PublicApiInputs['plans']['list'];
        return ok({
          items: fake.plans
            .filter(
              (plan) =>
                plan.offered !== false &&
                (input.workspaceKind === undefined || plan.workspaceKind === input.workspaceKind),
            )
            .map(publicPlan),
          nextCursor: null,
        });
      }
      case 'plans.get': {
        const input = (await validated(
          inputSchemaOf(operation),
          params,
          `${operation} input`,
        )) as PublicApiInputs['plans']['get'];
        const plan = fake.plans.find((entry) => entry.id === input.planId);
        if (plan === undefined) return refusal(operation, 'NOT_FOUND', 'Plan not found');
        return ok(publicPlan(plan));
      }
      case 'trialOffers.list': {
        const input = (await validated(
          inputSchemaOf(operation),
          params,
          `${operation} input`,
        )) as PublicApiInputs['trialOffers']['list'];
        return ok({
          items: fake.trialOffers.filter(
            (offer) =>
              (input.workspaceKind === undefined || offer.workspaceKind === input.workspaceKind) &&
              (input.planId === undefined || offer.planId === input.planId),
          ),
          nextCursor: null,
        });
      }
      case 'workspaces.billing.checkout.create':
      case 'workspaces.billing.portal.create': {
        const workspace = workspaceByRef(params.workspaceId);
        if (workspace === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        if (!workspaceCan(workspace, 'manageBilling'))
          return refusal(operation, 'FORBIDDEN', 'Workspace owner access required');
        return ok({
          url:
            operation === 'workspaces.billing.checkout.create'
              ? fake.sessionUrls.checkout
              : fake.sessionUrls.portal,
        });
      }
      case 'workspaces.trial.update': {
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), workspaceId: params.workspaceId },
          `${operation} input`,
        )) as PublicApiInputs['workspaces']['trial']['update'];
        const workspace = workspaceByRef(input.workspaceId);
        if (workspace === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        if (!workspaceCan(workspace, 'manageBilling'))
          return refusal(operation, 'FORBIDDEN', 'Workspace owner access required');
        if (workspace.basePlanId === null)
          return refusal(operation, 'NO_FREE_PLAN', 'This workspace has no free plan to switch to');
        const plan = changedTrialPlan(workspace, fake.plans, input.status);
        storeBilling(workspace.id, { plan });
        return ok(plan.trial);
      }
      case 'brains.list': {
        const input = (await validated(
          inputSchemaOf(operation),
          params,
          `${operation} input`,
        )) as BrainListQuery;
        const sign = input.sortOrder === 'asc' ? 1 : -1;
        const keyOf = (state: SettingsApiBrainState): number | null => {
          if (input.sortBy === 'size') return state.storedBytes.text + state.storedBytes.files;
          if (input.sortBy === 'documentStorage') return state.storedBytes.text;
          if (input.sortBy === 'assetStorage') return state.storedBytes.files;
          if (input.sortBy === 'createdAt') return Date.parse(state.createdAt);
          return state.lastOpenedAt === null ? null : Date.parse(state.lastOpenedAt);
        };
        const compare = (
          [aKey, aId]: BrainListPosition,
          [bKey, bId]: BrainListPosition,
        ): number => {
          if (aKey !== bKey) {
            if (aKey === null) return 1;
            if (bKey === null) return -1;
            return sign * (aKey - bKey);
          }
          return sign * (aId < bId ? -1 : aId > bId ? 1 : 0);
        };
        const sorted = `${input.sortBy}:${input.sortOrder}`;
        const cursor =
          input.cursor === undefined
            ? undefined
            : (JSON.parse(input.cursor) as readonly [string, number | null, string]);
        if (cursor !== undefined && cursor[0] !== sorted)
          return refusal(operation, 'CURSOR_MISMATCH', 'The cursor was issued for another sort.');
        const after: BrainListPosition | undefined =
          cursor === undefined ? undefined : [cursor[1], cursor[2]];
        const rows = [...fake.brains.values()]
          .filter((state) => state.brain.workspaceId === input.workspaceId)
          .map((state) => ({
            position: [keyOf(state), state.brain.id] as const,
            answer: brainAnswer(state, input.includeUsage === true),
          }))
          .toSorted((a, b) => compare(a.position, b.position))
          .filter((row) => after === undefined || compare(after, row.position) < 0);
        const page = rows.slice(0, input.limit);
        const last = page.at(-1);
        return ok({
          items: page.map((row) => row.answer),
          nextCursor:
            rows.length > input.limit && last !== undefined
              ? JSON.stringify([sorted, ...last.position])
              : null,
        });
      }
      case 'brains.get': {
        await fake.brainReadGates.get(params.brainId ?? '');
        const state = fake.brains.get(params.brainId ?? '');
        const failed = fake.failedCreations.get(params.brainId ?? '');
        if (state === undefined && failed !== undefined) return ok(failed);
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { brainId: params.brainId, includeUsage: params.includeUsage },
          `${operation} input`,
        )) as PublicApiInputs['brains']['get'];
        return ok(brainAnswer(state, input.includeUsage === true));
      }
      case 'brains.files.list':
        return destinationBrain(params.brainId, destination) === undefined
          ? refusal(operation, 'NOT_FOUND', 'Project not found', { resource: 'brain' })
          : params.folderId !== undefined || params.folderPath !== undefined
            ? refusal(operation, 'NOT_FOUND', 'Folder not found', { resource: 'folder' })
            : ok({
                status: 200,
                headers: {},
                body: { items: [], nextCursor: null, folderRevision: null },
              });
      case 'brains.documents.content.lookup':
      case 'brains.documents.lookup':
      case 'brains.documents.get':
        return destinationBrain(params.brainId, destination) === undefined
          ? refusal(operation, 'NOT_FOUND', 'Project not found', { resource: 'brain' })
          : refusal(operation, 'NOT_FOUND', 'Document not found', { resource: 'document' });
      case 'brains.bootstrap.get': {
        const state = destinationBrain(params.brainId, destination);
        return state === undefined
          ? refusal(operation, 'NOT_FOUND', 'Project not found', { resource: 'brain' })
          : ok({
              projectId: state.brain.id,
              projectName: state.brain.name,
              collabUrl: 'ws://127.0.0.1:9/collab',
              previewUrl: null,
              port: 443,
              singleFile: false,
              runtimeProfile: 'store-backed',
              searchProvider: null,
              commentsProvider: null,
              suspendHiddenCollaboration: false,
              collabLiveness: null,
              serverSkillMoves: false,
              account: null,
              localIdentity: {
                id: SETTINGS_API_ACCOUNT.userId,
                displayName: SETTINGS_API_ACCOUNT.name,
                displayEmail: SETTINGS_API_ACCOUNT.email,
                source: 'authenticated',
              },
            });
      }
      case 'brains.server.get':
      case 'brains.server.status.get':
        return destinationBrain(params.brainId, destination) === undefined
          ? refusal(operation, 'NOT_FOUND', 'Project not found', { resource: 'brain' })
          : ok(operation === 'brains.server.get' ? BRAIN_SERVER_FACTS : BRAIN_SERVER_STATUS);
      case 'brains.skills.list':
        return destinationBrain(params.brainId, destination) === undefined
          ? refusal(operation, 'NOT_FOUND', 'Project not found', { resource: 'brain' })
          : ok({ items: [], nextCursor: null, etag: null, hostAliases: {} });
      case 'brains.update': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), brainId: params.brainId },
          `${operation} input`,
        )) as PublicApiInputs['brains']['update'];
        const renameRefused = brainActionRefused(state, ['rename'], 'can_share');
        if (renameRefused)
          return refusal(operation, 'FORBIDDEN', renameRefused.message, renameRefused.data);
        const taken = [...fake.brains.values()].some(
          (other) =>
            other !== state &&
            other.brain.workspaceId === state.brain.workspaceId &&
            other.brain.alias === input.alias,
        );
        if (taken) return refusal(operation, 'ALIAS_TAKEN', 'Project alias taken');
        state.brain = {
          ...state.brain,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.alias === undefined ? {} : { alias: input.alias }),
          ...(input.description === undefined ? {} : { description: input.description }),
        };
        state.updatedAt = new Date().toISOString();
        return ok(brainAnswer(state, false));
      }
      case 'brains.delete': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        await validated(
          inputSchemaOf(operation),
          {
            params: { brainId: params.brainId },
            query: sentQuery(sent),
            body: sent.init.body ?? undefined,
          },
          `${operation} input`,
        );
        const deleteRefused = brainActionRefused(state, ['delete'], 'can_delete');
        if (deleteRefused)
          return refusal(operation, 'FORBIDDEN', deleteRefused.message, deleteRefused.data);
        if (
          params.expectedWorkspaceId !== undefined &&
          params.expectedWorkspaceId !== state.brain.workspaceId
        )
          return refusal(operation, 'PRECONDITION_FAILED', 'Brain moved');
        fake.brains.delete(state.brain.id);
        return ok({
          brainId: state.brain.id,
        });
      }
      case 'brains.members.list': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        return ok({
          items: brainMemberRows(
            state,
            brainRoster(state).map((member) => member.userId),
          ),
          nextCursor: null,
        });
      }
      case 'brains.members.add': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), brainId: params.brainId },
          `${operation} input`,
        )) as PublicApiInputs['brains']['members']['add'];
        const addRefused = memberMutationRefused(state, { kind: 'add', members: input.members });
        if (addRefused) return refusal(operation, 'FORBIDDEN', addRefused.message, addRefused.data);
        const directory = workspaceDirectory(state.brain.workspaceId);
        const ineligible = input.members
          .map((entry) => entry.userId)
          .filter((userId) => !directory.some((person) => person.userId === userId));
        if (ineligible.length > 0)
          return refusal(operation, 'MEMBERS_INELIGIBLE', 'Members ineligible', {
            userIds: ineligible,
          });
        const changes = input.members.filter(
          (entry) => brainRoleOf(state, entry.userId) !== entry.role,
        );
        if (changes.some((entry) => brainRoleOf(state, entry.userId) !== null))
          return refusal(operation, 'MEMBERS_INELIGIBLE', 'Already holds another role');
        assignBrainRoles(state, changes);
        return ok({
          members: brainMemberRows(
            state,
            input.members.map((entry) => entry.userId),
          ),
        });
      }
      case 'brains.members.update': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { params: { brainId: params.brainId, userId: params.userId }, body },
          `${operation} input`,
        )) as PublicApiInputs['brains']['members']['update'];
        const { userId } = input.params;
        const { role, ifMatch } = input.body;
        const held = brainRoleOf(state, userId);
        const updateRefused = memberMutationRefused(state, { kind: 'update', userId, role });
        if (updateRefused)
          return refusal(operation, 'FORBIDDEN', updateRefused.message, updateRefused.data);
        if (held === null) return refusal(operation, 'NOT_FOUND', 'Project member not found');
        if (ifMatch !== memberEtagOf(state, userId))
          return refusal(operation, 'PRECONDITION_FAILED', 'Role changed', {
            etag: memberEtagOf(state, userId),
          });
        if (!workspaceDirectory(state.brain.workspaceId).some((person) => person.userId === userId))
          return refusal(operation, 'MEMBERS_INELIGIBLE', 'Members ineligible', {
            userIds: [userId],
          });
        if (held === 'owner' && role !== 'owner' && brainOwnerCount(state) === 1)
          return refusal(operation, 'LAST_OWNER', 'Last owner');
        if (userId === signedIn().userId) {
          state.role = role;
          if (held !== role) changeRoleRevision(state, userId);
        } else assignBrainRoles(state, held === role ? [] : [{ userId, role }]);
        return ok(brainMemberRows(state, [userId])[0]);
      }
      case 'brains.members.remove': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          {
            params: { brainId: params.brainId, userId: params.userId },
            query: sentQuery(sent),
          },
          `${operation} input`,
        )) as PublicApiInputs['brains']['members']['remove'];
        const { userId } = input.params;
        const held = brainRoleOf(state, userId);
        const removeRefused = memberMutationRefused(state, { kind: 'remove', userId });
        if (removeRefused)
          return refusal(operation, 'FORBIDDEN', removeRefused.message, removeRefused.data);
        if (held === null) return refusal(operation, 'NOT_FOUND', 'Project member not found');
        if (input.query.ifMatch !== memberEtagOf(state, userId))
          return refusal(operation, 'PRECONDITION_FAILED', 'Role changed', {
            etag: memberEtagOf(state, userId),
          });
        if (held === 'owner' && brainOwnerCount(state) === 1)
          return refusal(operation, 'LAST_OWNER', 'Last owner');
        const [removed] = brainMemberRows(state, [userId]);
        changeRoleRevision(state, userId);
        if (userId === signedIn().userId) dropAccount(state);
        else setPersonRole(state, userId, null);
        return ok(removed);
      }
      case 'brains.leave': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined || !state.accountNamed)
          return refusal(operation, 'NOT_FOUND', 'Project not found');
        await validated(inputSchemaOf(operation), params, `${operation} input`);
        if (state.role === 'owner' && brainOwnerCount(state) === 1)
          return refusal(operation, 'LAST_OWNER', 'Last owner');
        changeRoleRevision(state, signedIn().userId);
        dropAccount(state);
        return ok({ brainId: state.brain.id });
      }
      case 'brains.audience.get': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        return ok(savedAudience(state));
      }
      case 'brains.audience.update': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), brainId: params.brainId },
          `${operation} input`,
        )) as PublicApiInputs['brains']['audience']['update'];
        const audienceRefused = brainActionRefused(state, ['manageOwners'], 'can_manage_owners');
        if (audienceRefused)
          return refusal(operation, 'FORBIDDEN', audienceRefused.message, audienceRefused.data);
        if (input.ifMatch !== audienceEtag(state))
          return refusal(operation, 'PRECONDITION_FAILED', 'Audience changed', {
            etag: audienceEtag(state),
          });
        if (
          input.keep.length > 0 &&
          (input.audience !== 'restricted' || (state.brain.audience ?? 'team') !== 'team')
        )
          return refusal(operation, 'BAD_REQUEST', 'Kept members are only accepted from Team');
        const inherited = inheritedMemberIds(state);
        const departed = input.keep
          .map((entry) => entry.userId)
          .filter((userId) => !inherited.includes(userId));
        if (departed.length > 0)
          return refusal(operation, 'MEMBERS_INELIGIBLE', 'Members ineligible', {
            userIds: departed,
          });
        for (const { userId, role } of input.keep) {
          changeRoleRevision(state, userId);
          setPersonRole(state, userId, role);
        }
        state.brain = { ...state.brain, audience: input.audience };
        return ok(savedAudience(state));
      }
      case 'brains.transfers.preview': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          {
            brainId: params.brainId,
            targetWorkspaceId: params.targetWorkspaceId,
            audience: params.audience,
          },
          `${operation} input`,
        )) as PublicApiInputs['brains']['transfers']['preview'];
        if (input.targetWorkspaceId === state.brain.workspaceId)
          return refusal(operation, 'SAME_WORKSPACE', 'Same workspace');
        const target = fake.workspaces.find((entry) => entry.id === input.targetWorkspaceId);
        if (target === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        const previewRefused = brainActionRefused(state, ['delete'], 'can_delete');
        if (previewRefused)
          return refusal(operation, 'FORBIDDEN', previewRefused.message, previewRefused.data);
        return ok(transferPreviewOf(state, target, input.audience));
      }
      case 'brains.transfer': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), brainId: params.brainId },
          `${operation} input`,
        )) as PublicApiInputs['brains']['transfer'];
        if (input.targetWorkspaceId === state.brain.workspaceId)
          return refusal(operation, 'SAME_WORKSPACE', 'Same workspace');
        const target = fake.workspaces.find((entry) => entry.id === input.targetWorkspaceId);
        if (target === undefined) return refusal(operation, 'NOT_FOUND', 'Workspace not found');
        if (
          whyNot(readWorkspaceCapabilities(target.capabilities), 'createBrains').includes(
            'insufficient_role',
          )
        )
          return refusal(operation, 'FORBIDDEN', 'Project action is not permitted');
        const transferRefused = brainActionRefused(state, ['delete'], 'can_delete');
        if (transferRefused)
          return refusal(operation, 'FORBIDDEN', transferRefused.message, transferRefused.data);
        const alias = input.alias ?? state.brain.alias;
        const inTarget = [...fake.brains.values()].filter(
          (other) => other.brain.workspaceId === target.id,
        );
        const source = fake.workspaces.find((entry) => entry.id === state.brain.workspaceId);
        if ((source !== undefined && readOnlyOf(source)) || readOnlyOf(target))
          return refusal(operation, 'WORKSPACE_READ_ONLY', 'Read-only workspace');
        const limit = brainLimits.get(target.id);
        if (limit !== undefined && inTarget.length >= limit)
          return refusal(operation, 'PLAN_LIMIT', 'Plan limit', {
            limit: 'brainCount',
            maximum: limit,
          });
        if (inTarget.some((other) => other.brain.alias === alias))
          return refusal(operation, 'ALIAS_TAKEN', 'Alias taken');
        const preview = transferPreviewOf(state, target, input.audience);
        if (input.preview !== preview.preview)
          return refusal(operation, 'PREVIEW_CHANGED', 'Preview changed');
        const kept = new Map<string, TransferEffect>();
        for (const [userId, effect] of transferEffectsOf(state, target, preview.audience))
          if (!effect.startsWith('loses_')) kept.set(userId, effect);
        const affected = new Set(
          transferEffectsOf(state, target, preview.audience).map(([userId]) => userId),
        );
        state.people = state.people.flatMap((person) => {
          if (!affected.has(person.userId)) return [person];
          const effect = kept.get(person.userId);
          if (effect === undefined) return [];
          return [effect === 'keeps_documents' ? { ...person, role: null } : person];
        });
        state.brain = {
          ...state.brain,
          workspaceId: target.id,
          alias,
          audience: preview.audience,
        };
        state.updatedAt = new Date().toISOString();
        return ok(brainAnswer(state, false));
      }
      case 'brains.site.pages.list': {
        const brainId = params.brainId ?? '';
        if (!brainKnown(brainId)) return refusal(operation, 'NOT_FOUND', 'Brain not found');
        const pages = sitePages.get(brainId) ?? [];
        const start = Number(params.cursor ?? 0);
        const end = start + Number(params.limit ?? PAGE_LIMIT_DEFAULT);
        return ok({
          items: pages.slice(start, end),
          nextCursor: end < pages.length ? String(end) : null,
        });
      }
      case 'brains.site.pages.get':
      case 'brains.site.pages.unpublish': {
        const brainId = params.brainId ?? '';
        const pages = sitePages.get(brainId) ?? [];
        const page = pages.find((entry) => entry.id === params.pageId);
        if (page === undefined) return refusal(operation, 'NOT_FOUND', 'Page not found');
        if (operation === 'brains.site.pages.get') return ok(page);
        const unpublishedPage: SitePage = {
          ...page,
          status: 'unpublished',
          liveSnapshotId: null,
          liveSourceHash: null,
          publishedBy: null,
          unpublishedAt: new Date(fake.serverNow()).toISOString(),
        };
        sitePages.set(
          brainId,
          pages.map((entry) => (entry === page ? unpublishedPage : entry)),
        );
        return ok(unpublishedPage);
      }
      case 'brains.settings.get': {
        const brainId = params.brainId ?? '';
        if (!brainKnown(brainId)) return refusal(operation, 'NOT_FOUND', 'Brain not found');
        return ok(
          await brainSettingsService(brainSettingsState(brainId)).read({
            canChange: mayEditBrain(brainId),
          }),
        );
      }
      case 'brains.space.get': {
        const state = fake.brains.get(params.brainId ?? '');
        const space = fake.space.get(params.brainId ?? '');
        if (state === undefined || space === undefined)
          return refusal(operation, 'NOT_FOUND', 'Project not found');
        const { breakdown: _breakdown, ...totals } = space.space;
        return ok(params.includeBreakdown === 'true' ? space.space : totals);
      }
      case 'brains.space.documents.list':
      case 'brains.space.assets.list': {
        const space = fake.space.get(params.brainId ?? '');
        if (space === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const listed = operation === 'brains.space.assets.list' ? space.assets : space.documents;
        const start = params.cursor === undefined ? 0 : Number(params.cursor);
        if (params.cursor !== undefined && !(Number.isSafeInteger(start) && start > 0))
          return refusal(operation, 'BAD_REQUEST', 'Invalid cursor');
        const end = start + Number(params.limit ?? 50);
        return ok({
          items: listed.slice(start, end),
          nextCursor: end < listed.length ? String(end) : null,
        });
      }
      case 'brains.documents.delete':
      case 'brains.assets.delete': {
        const asset = operation === 'brains.assets.delete';
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined)
          return refusal(operation, 'NOT_FOUND', 'Project not found', { resource: 'brain' });
        const input = (await validated(
          inputSchemaOf(operation),
          {
            params: asset
              ? { brainId: params.brainId, assetId: params.assetId }
              : { brainId: params.brainId, documentId: params.documentId },
            ...(params.permanent === undefined ? {} : { query: { permanent: params.permanent } }),
          },
          `${operation} input`,
        )) as
          | PublicApiInputs['brains']['documents']['delete']
          | PublicApiInputs['brains']['assets']['delete'];
        const deleteRefused = brainServerRefused(state.brain.id, 'can_edit');
        if (deleteRefused)
          return refusal(operation, 'FORBIDDEN', deleteRefused.message, deleteRefused.data);
        const id = 'assetId' in input.params ? input.params.assetId : input.params.documentId;
        const space = fake.space.get(state.brain.id);
        const listed = asset ? space?.assets : space?.documents;
        const index = listed?.findIndex((candidate) => candidate.id === id) ?? -1;
        const item = listed?.[index];
        if (space === undefined || listed === undefined || item === undefined)
          return refusal(operation, 'NOT_FOUND', asset ? 'Asset not found' : 'Document not found', {
            resource: asset ? 'asset' : 'document',
          });
        listed.splice(index, 1);
        const deletedItem = asset
          ? { asset: assetItem(item.path, { id, size: item.bytes }) }
          : { document: documentItem(item.path, { id, size: item.bytes }) };
        if (input.query?.permanent === true) return ok({ ...deletedItem, trashEntry: null });
        const deletedAt = Date.now();
        const expiresAt = deletedAt + 7 * 24 * 60 * 60 * 1000;
        const entry: SettingsApiTrashEntry = {
          id: `trash-${item.path.replaceAll('/', '-')}`,
          kind: asset ? 'asset' : 'document',
          path: item.path,
          deletedAt: new Date(deletedAt).toISOString(),
          createdAt: new Date(deletedAt).toISOString(),
          expiresAt: new Date(expiresAt).toISOString(),
          bytes: item.bytes,
          fileCount: 1,
        };
        const trash = fake.trash.get(state.brain.id);
        if (trash === undefined)
          fake.trash.set(state.brain.id, {
            entries: [entry],
            retentionDays: 7,
            restoredPaths: {},
            entriesEmptyLeaves: 0,
          });
        else trash.entries.push(entry);
        return ok({ ...deletedItem, trashEntry: entry });
      }
      case 'brains.documentShares.list': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const listRefused = brainActionRefused(state, ['manageExistingAccess'], 'can_share');
        if (listRefused)
          return refusal(operation, 'FORBIDDEN', listRefused.message, listRefused.data);
        const items = (fake.documentShares.get(state.brain.id) ?? []).toSorted((left, right) =>
          right.sharedAt.localeCompare(left.sharedAt),
        );
        return ok({ items, nextCursor: null });
      }
      case 'brains.documents.access.remove': {
        const state = fake.brains.get(params.brainId ?? '');
        if (state === undefined) return refusal(operation, 'NOT_FOUND', 'Project not found');
        const input = (await validated(
          inputSchemaOf(operation),
          {
            params: {
              brainId: params.brainId,
              documentId: params.documentId,
              userId: params.userId,
            },
            query: sentQuery(sent),
          },
          `${operation} input`,
        )) as PublicApiInputs['brains']['documents']['access']['remove'];
        const removeReasons = brainActionReasons(
          { kind: 'role', role: state.role, workspaceReadOnly: workspaceReadOnly(state) },
          ['share'],
        );
        if (removeReasons.length > 0)
          return refusal(
            operation,
            'FORBIDDEN',
            blockedOnlyBy(removeReasons, 'workspace_read_only')
              ? workspaceReadOnlyMessage('document')
              : 'You do not have permission to manage this document access.',
            { reason: 'permission', retryable: false, reasons: removeReasons },
          );
        const shares = fake.documentShares.get(state.brain.id) ?? [];
        const selected = shares.find(
          (share) =>
            share.document.id === input.params.documentId &&
            share.person.user.userId === input.params.userId,
        );
        if (selected === undefined) return refusal(operation, 'NOT_FOUND', 'File access not found');
        if (selected.etag !== input.query.ifMatch)
          return refusal(operation, 'PRECONDITION_FAILED', 'Share changed', {
            etag: selected.etag,
          });
        fake.documentShares.set(
          state.brain.id,
          shares.filter((share) => share !== selected),
        );
        return ok({
          entry: {
            kind: selected.person.kind,
            user: selected.person.user,
            role: selected.role,
            direct: { role: selected.role, etag: selected.etag },
            inheritedFrom: 'document',
          },
        });
      }
      case 'brains.trash.list': {
        const brainId = params.brainId ?? '';
        if (!trashKnown(brainId)) return refusal(operation, 'NOT_FOUND', 'Brain not found');
        const trash = fake.trash.get(brainId);
        const newestFirst = (trash?.entries ?? []).toSorted(
          (a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt),
        );
        const { cursor, limit } = (await validated(
          inputSchemaOf(operation),
          { brainId, cursor: params.cursor, limit: params.limit },
          `${operation} input`,
        )) as { readonly cursor?: string; readonly limit: number };
        const at = Number(cursor ?? '0');
        return ok({
          items: newestFirst.slice(at, at + limit),
          nextCursor: at + limit < newestFirst.length ? String(at + limit) : null,
          retentionDays: trash?.retentionDays ?? 7,
        });
      }
      case 'brains.trash.restore':
      case 'brains.trash.delete': {
        const brainId = params.brainId ?? '';
        if (!trashKnown(brainId)) return refusal(operation, 'NOT_FOUND', 'Brain not found');
        const entryRefused = brainServerRefused(brainId, 'can_edit');
        if (entryRefused)
          return refusal(operation, 'FORBIDDEN', entryRefused.message, entryRefused.data);
        const trash = fake.trash.get(brainId);
        const entry = trash?.entries.find((candidate) => candidate.id === params.entryId);
        if (trash === undefined || entry === undefined)
          return refusal(operation, 'NOT_FOUND', 'Trash entry not found');
        trash.entries = trash.entries.filter((candidate) => candidate !== entry);
        if (operation === 'brains.trash.delete') return ok({ entry });
        return ok({
          entry,
          restoredPath: trash.restoredPaths[entry.id] ?? entry.path,
          filesMissing: false,
        });
      }
      case 'brains.trash.empty': {
        const brainId = params.brainId ?? '';
        if (!trashKnown(brainId)) return refusal(operation, 'NOT_FOUND', 'Brain not found');
        const emptyRefused = brainServerRefused(brainId, 'can_edit');
        if (emptyRefused)
          return refusal(operation, 'FORBIDDEN', emptyRefused.message, emptyRefused.data);
        const trash = fake.trash.get(brainId);
        if (trash === undefined) return ok({ removed: 0, failed: 0 });
        const left = trash.entries.slice(0, trash.entriesEmptyLeaves);
        const removed = trash.entries.length - left.length;
        trash.entries = left;
        return ok({ removed, failed: left.length });
      }
      case 'brains.settings.update': {
        const brainId = params.brainId ?? '';
        if (!brainKnown(brainId)) return refusal(operation, 'NOT_FOUND', 'Brain not found');
        const input = (await validated(
          inputSchemaOf(operation),
          { ...(body as object), brainId },
          `${operation} input`,
        )) as PublicApiInputs['brains']['settings']['update'];
        const settingsRefused = brainServerRefused(brainId, 'can_edit');
        if (settingsRefused)
          return refusal(operation, 'FORBIDDEN', settingsRefused.message, settingsRefused.data);
        const outcome = await brainSettingsService(brainSettingsState(brainId)).change({
          set: input.set,
          reset: input.reset,
        });
        switch (outcome.kind) {
          case 'stored':
          case 'unchanged':
            return ok(outcome.answer);
          case 'invalid':
            return refusal(operation, 'BAD_REQUEST', 'Input validation failed', {
              issues: outcome.issues.map(({ path, message }) => ({ path: [...path], message })),
            });
          case 'unreadable':
            return refusal(operation, 'SETTINGS_UNREADABLE', outcome.unreadable.message);
        }
      }
    }
  };

  const usageAnswer = async (): Promise<Response> => {
    const scopePath = getBrainScope().brainPath;
    const state = [...fake.brains.values()].find((candidate) => {
      const workspace = fake.workspaces.find((entry) => entry.id === candidate.brain.workspaceId);
      return (
        workspace !== undefined && `/${workspace.alias}/${candidate.brain.alias}` === scopePath
      );
    });
    if (state === undefined)
      throw new Error(`the settings fake has no project at the scope ${scopePath ?? '(none)'}`);
    return Response.json(await validated(StorageUsageSchema, state.usage, 'uploads.usage'));
  };

  const serve = async (
    request: SettingsApiRequest,
    respond: () => Promise<Response>,
  ): Promise<Response> => {
    fake.requests.push(request);
    const waiting = holds.get(request.operation);
    const holdAt = waiting?.findIndex((candidate) => candidate.only?.(request) ?? true) ?? -1;
    const hold = holdAt < 0 ? undefined : waiting?.splice(holdAt, 1)[0];
    hold?.reach(request);
    if (hold?.phase === 'request') await abortable(hold.gate, request.init.signal);
    const standing = standingFailures.get(request.operation);
    const failure =
      failures.get(request.operation)?.shift() ??
      ((standing?.only?.(request) ?? true) ? standing?.failure : undefined);
    const answerGate = () =>
      hold?.phase === 'answer' ? abortable(hold.gate, request.init.signal) : Promise.resolve();
    try {
      if (failure === undefined) {
        const response = replacedAnswers.has(request.operation)
          ? Response.json(replacedAnswers.get(request.operation))
          : await respond();
        await answerGate();
        response.headers.set('date', new Date(fake.serverNow()).toUTCString());
        return response;
      }
      if (failure.applied) await respond();
      await answerGate();
      if ('answer' in failure) throw new TypeError('Failed to fetch');
      const unchecked = 'uncheckedData' in failure;
      const data = 'uncheckedData' in failure ? failure.uncheckedData : failure.data;
      if (request.operation === 'uploads.usage')
        return Response.json({ message: failure.message ?? 'Failed' }, { status: failure.status });
      if (failure.status === 500)
        return Response.json(
          {
            code: 'INTERNAL_SERVER_ERROR',
            message: failure.message ?? 'Internal server error',
          },
          { status: 500 },
        );
      if (failure.status === PUBLIC_API_ERROR_STATUS_MAP.CONFLICT && namesPrincipalMismatch(data))
        return principalMismatchResponse();
      const procedure: ContractProcedure = ROUTES[request.operation].procedure;
      if (
        unchecked &&
        failure.code !== undefined &&
        !Object.hasOwn(procedure['~orpc'].errorMap, failure.code)
      )
        return Response.json(
          {
            defined: true,
            code: failure.code,
            message: failure.message ?? 'Injected failure',
            ...(data === undefined ? {} : { data }),
          },
          { status: failure.status },
        );
      const injected =
        'code' in failure && failure.code !== undefined
          ? { code: failure.code, data }
          : injectedFailure(procedure, failure.status, data);
      if (injected === undefined)
        throw new SettingsApiContractViolation(
          `the settings fake answered ${request.operation} outside the contract: it declares no ${failure.status}`,
        );
      return await contractResponse(request.operation, {
        kind: 'error',
        code: injected.code,
        message: failure.message ?? 'Injected failure',
        data: injected.data,
        ...(unchecked ? { unchecked } : {}),
      });
    } catch (error) {
      if (error instanceof SettingsApiContractViolation) fake.violations.push(error);
      throw error;
    }
  };

  const describe = (
    operation: SettingsApiOperation,
    scope: SettingsApiScope,
    url: URL,
    init: RequestInit,
    match: RegExpExecArray,
  ): SettingsApiRequest => {
    const { at = '', ...params } = { ...Object.fromEntries(url.searchParams), ...match.groups };
    return {
      operation,
      scope,
      method: init.method ?? 'GET',
      url: url.href,
      destination: at,
      params,
      body: parsedBody(init),
      init,
      keepalive: init.keepalive === true,
    };
  };

  const namesAnotherAccount = (init: RequestInit): boolean => {
    const expected = new Headers(init.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId);
    return expected !== null && fake.account !== null && expected !== fake.account.userId;
  };

  const sessionRefusal = (url: URL): Response | undefined => {
    if (!NOTIFICATIONS_PATH.test(url.pathname)) return undefined;
    if (fake.account === null) return signedOutResponse();
    return fake.account.deactivatedAt === null ? undefined : accountDeactivatedResponse();
  };

  const contractRoute = (
    scope: SettingsApiScope,
    url: URL,
    init: RequestInit,
  ): Promise<Response> | undefined => {
    const method = init.method ?? 'GET';
    for (const [operation, route] of Object.entries(ROUTES) as [
      ContractOperation,
      ContractRoute,
    ][]) {
      if (route.method !== method) continue;
      const match = route.path.exec(url.pathname);
      if (match === null) continue;
      const request = describe(operation, scope, url, init, match);
      if (
        localBrain !== undefined &&
        scope !== 'account' &&
        (request.destination === '' || request.destination === localBrainPath(localBrain.id)) &&
        !WORKSPACE_BRAIN_PATH.test(url.pathname) &&
        (operation === 'brains.get' || operation === 'brains.update') &&
        (request.params.brainId === 'local' || request.params.brainId === localBrain.id)
      ) {
        return serve(request, async () => {
          if (operation === 'brains.get') return contractResponse(operation, ok(localBrain));
          const input = (await validated(
            inputSchemaOf(operation),
            {
              ...(request.body as object),
              brainId: request.params.brainId,
            },
            `${operation} input`,
          )) as PublicApiInputs['brains']['update'];
          if (input.alias !== undefined)
            return contractResponse(
              operation,
              refusal(
                operation,
                'BAD_REQUEST',
                'Changing a local brain’s alias is not supported yet; change its name instead.',
              ),
            );
          if (input.name !== undefined) localBrain.name = input.name.trim();
          if (input.description !== undefined) localBrain.description = input.description.trim();
          return contractResponse(operation, ok(localBrain));
        });
      }
      return serve(request, async () =>
        namesAnotherAccount(init)
          ? principalMismatchResponse()
          : fake.account !== null &&
              fake.account.deactivatedAt !== null &&
              !DEACTIVATED_ACCOUNT_OPERATIONS.has(operation)
            ? deactivatedAccountAnswer(operation)
            : contractResponse(
                operation,
                await answerFor(
                  operation,
                  canonicalParams(url, request.params),
                  request.body,
                  request.destination,
                  request,
                ),
              ),
      );
    }
    const refused = sessionRefusal(url);
    return refused === undefined ? undefined : Promise.resolve(refused);
  };

  routePublicApiRequests(
    window,
    (scope, target, init) =>
      contractRoute(scope, new URL(String(target), location.href), init) ?? fetch(target, init),
  );

  const previousFetch = globalThis.fetch;
  const fetchStub = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const match = USAGE_PATH.exec(url.pathname);
    if (match !== null && (init.method ?? 'GET') === 'GET')
      return serve(describe('uploads.usage', 'fetch', url, init, match), usageAnswer);
    const routed = contractRoute('fetch', url, init);
    if (routed !== undefined) return routed;
    if (url.pathname.includes('/v1/') && namesAnotherAccount(init))
      return Promise.resolve(principalMismatchResponse());
    return previousFetch(input, init);
  });
  vi.stubGlobal('fetch', fetchStub);

  return fake;
}

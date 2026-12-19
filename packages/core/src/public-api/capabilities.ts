import * as z from 'zod';
import { WORKSPACE_ROLES } from '../public-api-values.ts';
import {
  BRAIN_ACTION_REGISTRY,
  BRAIN_REFUSAL_ONLY_ACTIONS,
  editBrain,
  UNREPORTED_BRAIN_PERMISSIONS,
} from './brain/actions.ts';
import type { AnyBrainActionEntry, BrainBlockingRule, BrainRule } from './brain/define.ts';
import { BRAIN_RULE, STORAGE_LIMIT_RULES } from './brain/rules.ts';
import {
  type BrainAssignment,
  type BrainMemberChange,
  type BrainMemberChangePermission,
  brainMemberChangePermission,
  losesLastBrainOwner,
} from './brain-member-decisions.ts';
import {
  BRAIN_ROLES,
  type BrainActionPermission,
  type BrainCapabilities,
  type BrainPermissionAction,
  type BrainRole,
  BrainRoleSchema,
  brainPermissionAction,
  brainRoleGrants,
  checkedBrainPermission,
  checkedBrainPermissionAction,
  grantsBrainPermission,
} from './brain-permissions.ts';
import { type Capabilities, readCapabilities } from './capability-list.ts';
import { capabilityObjectSchema, capabilityObjectSchemaWith } from './capability-list-schema.ts';
import { type DocumentPermission, DocumentPermissionSchema } from './document-permissions.ts';
import { brainRoleCapabilities } from './effective-brain-access.ts';
import {
  type CapabilityReason,
  inReasonOrder,
  type ReasonOf,
  reasonMeanings,
  reasonsCarriedBy,
} from './reasons.ts';
import { responseEnum } from './response-enum.ts';
import type { BrainLimitStatuses, EntitlementLimitName } from './workspace-entitlement-state.ts';
import type {
  WorkspaceMemberAuthority,
  WorkspaceMemberPermission,
  WorkspaceRole,
  WorkspaceRosterEntry,
} from './workspace-member-decisions.ts';

const INSUFFICIENT_ROLE = 'insufficient_role' satisfies CapabilityReason;
const BRAIN_SETTING_UP = 'brain_setting_up' satisfies ReasonOf<'brain'>;
const BRAIN_REOPENING = 'brain_reopening' satisfies ReasonOf<'brain'>;
const BRAIN_CREATION_FAILED = 'brain_creation_failed' satisfies ReasonOf<'brain'>;
const MEMBERSHIP_PENDING = 'membership_pending' satisfies ReasonOf<'workspaceMember'>;
export const DOCUMENT_SHARE_ONLY = 'document_share_only' satisfies ReasonOf<'document'>;
export const STORAGE_LIMIT_REACHED = 'storage_limit_reached' satisfies ReasonOf<'brain'>;

export type KnownBrainCapabilityReason = ReasonOf<'brain'>;

type BrainGate = AnyBrainActionEntry;

type ReportedBrainPermission = Exclude<BrainPermissionAction, UnreportedBrainPermission>;

export type UnreportedBrainPermission = keyof typeof UNREPORTED_BRAIN_PERMISSIONS;

export type BrainCapabilityAction = keyof typeof BRAIN_ACTION_REGISTRY;

export const BRAIN_ACTIONS = Object.keys(BRAIN_ACTION_REGISTRY) as readonly BrainCapabilityAction[];

const BRAIN_ACTION_GATES: { readonly [A in BrainAction]: BrainGate } = {
  ...BRAIN_ACTION_REGISTRY,
  ...BRAIN_REFUSAL_ONLY_ACTIONS,
};

export type BrainAction = BrainCapabilityAction | keyof typeof BRAIN_REFUSAL_ONLY_ACTIONS;

type BrainActionTable = typeof BRAIN_ACTION_REGISTRY & typeof BRAIN_REFUSAL_ONLY_ACTIONS;

export type BrainLimitedAction = {
  [A in BrainAction]: BrainActionTable[A]['limitedBy'] extends readonly [] ? never : A;
}[BrainAction];

const BRAIN_BLOCKING_RULES = Object.values(BRAIN_RULE);

function everyActionRules(gate: BrainGate): readonly BrainBlockingRule[] {
  return BRAIN_BLOCKING_RULES.filter((rule) => gate.blockedWhen.includes(rule));
}

function storageRules(gate: BrainGate): readonly BrainRule[] {
  return gate.limitedBy.map((name): BrainRule => STORAGE_LIMIT_RULES[name]);
}

function blockingStorageRules(limits: BrainLimitStatuses, gate: BrainGate): BrainRule[] {
  return storageRules(gate).filter((rule) =>
    rule.refusesWhen({ workspaceReadOnly: false, storageLimits: limits }),
  );
}

export function brainActionLimitReached(
  limits: BrainLimitStatuses,
  action: BrainLimitedAction,
): EntitlementLimitName | undefined {
  return blockingStorageRules(limits, BRAIN_ACTION_GATES[action])[0]?.storageLimit;
}

const BRAIN_SCHEMAS = capabilityObjectSchema({
  id: 'Brain',
  subject: 'on the brain',
  actions: Object.fromEntries(
    BRAIN_ACTIONS.map((action) => [
      action,
      `Whether you can ${BRAIN_ACTION_REGISTRY[action].description}.`,
    ]),
  ) as Record<BrainCapabilityAction, string>,
  reasonsFor: (action) => [
    INSUFFICIENT_ROLE,
    BRAIN_SETTING_UP,
    BRAIN_REOPENING,
    BRAIN_CREATION_FAILED,
    ...everyActionRules(BRAIN_ACTION_REGISTRY[action]).map(({ reason }) => reason),
    ...storageRules(BRAIN_ACTION_REGISTRY[action]).map(({ reason }) => reason),
  ],
  reasons: reasonMeanings('brain'),
});

export const BrainCapabilitiesSchema = BRAIN_SCHEMAS;

export type BrainCapabilityList = z.output<typeof BrainCapabilitiesSchema>;

export interface BrainCapability {
  allowed: boolean;
  reasons: KnownBrainCapabilityReason[];
}

export type BrainCapabilityInputs =
  | { readonly kind: 'setting_up' }
  | { readonly kind: 'reopening' }
  | { readonly kind: 'creation_failed' }
  | {
      readonly kind: 'role';
      readonly role: BrainRole;
      readonly workspaceReadOnly: boolean;
      readonly limits?: BrainLimitStatuses;
    };

export type BrainActionInputs =
  | BrainCapabilityInputs
  | { readonly kind: 'state_only'; readonly workspaceReadOnly: boolean };

export interface BrainCapabilityAnswer {
  readonly capabilities: Record<BrainCapabilityAction, BrainCapability>;
}

type BlockingReasons = readonly KnownBrainCapabilityReason[];

type RoleBlockingReason = typeof INSUFFICIENT_ROLE | BrainBlockingRule['reason'];

function readOnlyReasons(workspaceReadOnly: boolean, gate: BrainGate): RoleBlockingReason[] {
  return everyActionRules(gate)
    .filter((rule) => rule.refusesWhen({ workspaceReadOnly }))
    .map(({ reason }) => reason);
}

function roleBlockingReasons(
  role: BrainRole,
  workspaceReadOnly: boolean,
  gate: BrainGate,
): RoleBlockingReason[] {
  const readOnly = readOnlyReasons(workspaceReadOnly, gate);
  return brainRoleGrants(role, checkedBrainPermissionAction(gate.name))
    ? readOnly
    : [INSUFFICIENT_ROLE, ...readOnly];
}

function gateReasons(inputs: BrainActionInputs, gate: BrainGate): BlockingReasons {
  if (inputs.kind === 'setting_up') return [BRAIN_SETTING_UP];
  if (inputs.kind === 'reopening') return [BRAIN_REOPENING];
  if (inputs.kind === 'creation_failed') return [BRAIN_CREATION_FAILED];
  if (inputs.kind === 'state_only') return readOnlyReasons(inputs.workspaceReadOnly, gate);
  const limited =
    inputs.limits === undefined
      ? []
      : blockingStorageRules(inputs.limits, gate).map(({ reason }) => reason);
  return [...roleBlockingReasons(inputs.role, inputs.workspaceReadOnly, gate), ...new Set(limited)];
}

export function brainActionReasons(
  inputs: BrainActionInputs,
  actions: readonly BrainAction[],
): KnownBrainCapabilityReason[] {
  return inReasonOrder(
    new Set(actions.flatMap((action) => gateReasons(inputs, BRAIN_ACTION_GATES[action]))),
  );
}

const changeSetting = { change: 'Whether you can set or reset this setting now.' };

export const BrainSettingCapabilitiesSchema = capabilityObjectSchema({
  id: 'BrainSetting',
  subject: 'with this setting',
  actions: changeSetting,
  reasonsFor: () => reasonsCarriedBy('brainSetting'),
  reasons: reasonMeanings('brainSetting'),
});

export const LocalDeviceSettingCapabilitiesSchema = capabilityObjectSchema({
  id: 'LocalDeviceSetting',
  subject: 'with this setting',
  actions: changeSetting,
  reasonsFor: () => reasonsCarriedBy('deviceSetting'),
  reasons: reasonMeanings('deviceSetting'),
});

export const LocalMySettingCapabilitiesSchema = capabilityObjectSchema({
  id: 'LocalMySetting',
  subject: 'with this setting',
  actions: changeSetting,
  reasonsFor: () => reasonsCarriedBy('localAccountSetting'),
  reasons: reasonMeanings('localAccountSetting'),
});

export const AccountSettingCapabilitiesSchema = capabilityObjectSchema({
  id: 'AccountSetting',
  subject: 'with this setting',
  actions: changeSetting,
  reasonsFor: () => [],
  reasons: {},
});

export type BrainSettingAccess =
  | { readonly kind: 'role'; readonly role: BrainRole; readonly workspaceReadOnly: boolean }
  | { readonly kind: 'local'; readonly gitHeld: boolean }
  | { readonly kind: 'admitted' };

export function brainSettingCapabilities(
  facts: BrainSettingAccess & { readonly settingBlocked: boolean },
) {
  const blocked = new Set<ReasonOf<'brainSetting'> | KnownBrainCapabilityReason>();
  if (facts.kind === 'role') {
    for (const reason of brainActionReasons(facts, [editBrain.name])) blocked.add(reason);
  } else if (facts.kind === 'local' && facts.gitHeld) {
    blocked.add('git_operation_in_progress');
  }
  if (facts.settingBlocked) blocked.add('settings_unreadable');
  const reasons = inReasonOrder(blocked);
  return { change: { allowed: reasons.length === 0, reasons } };
}

function isReportedBrainPermission(
  action: BrainPermissionAction,
): action is ReportedBrainPermission {
  return !Object.hasOwn(UNREPORTED_BRAIN_PERMISSIONS, action);
}

function permissionGate(permission: BrainActionPermission): BrainGate | undefined {
  const action = brainPermissionAction(permission);
  return isReportedBrainPermission(action) ? BRAIN_ACTION_REGISTRY[action] : undefined;
}

export function brainPermissionReasons(
  inputs: BrainActionInputs,
  permission: BrainActionPermission,
): KnownBrainCapabilityReason[] {
  const gate = permissionGate(permission);
  return gate === undefined ? [] : inReasonOrder(new Set(gateReasons(inputs, gate)));
}

export function brainCapabilities(inputs: BrainCapabilityInputs): BrainCapabilityAnswer {
  return {
    capabilities: Object.fromEntries(
      BRAIN_ACTIONS.map((action) => {
        const reasons = [...gateReasons(inputs, BRAIN_ACTION_REGISTRY[action])];
        return [action, { allowed: reasons.length === 0, reasons }];
      }),
    ) as Record<BrainCapabilityAction, BrainCapability>,
  };
}

export function readBrainCapabilities(
  capabilities: Capabilities<BrainCapabilityAction>,
): Capabilities<BrainCapabilityAction> {
  return readCapabilities(BRAIN_ACTIONS, capabilities);
}

export function brainActionPermission(action: BrainCapabilityAction): BrainActionPermission {
  return checkedBrainPermission(BRAIN_ACTION_REGISTRY[action].permission);
}

export function brainActionLimits(action: BrainCapabilityAction): readonly EntitlementLimitName[] {
  return storageRules(BRAIN_ACTION_REGISTRY[action]).flatMap(({ storageLimit }) =>
    storageLimit === undefined ? [] : [storageLimit],
  );
}

export function brainActionKeptWhileWorkspaceReadOnly(action: BrainCapabilityAction): boolean {
  return readOnlyReasons(true, BRAIN_ACTION_REGISTRY[action]).length === 0;
}

type PermissionRefusalReason = Exclude<KnownActionRefusalReason, typeof STORAGE_LIMIT_REACHED>;

export type BrainActionDenial =
  | {
      readonly refusal: 'permission';
      readonly permission: BrainActionPermission;
      readonly reasons: readonly [PermissionRefusalReason, ...PermissionRefusalReason[]];
    }
  | { readonly refusal: 'storage'; readonly limit: EntitlementLimitName };

type BrainRoleInputs = Extract<BrainCapabilityInputs, { kind: 'role' }>;

function denialOf(
  reasons: readonly KnownActionRefusalReason[],
  permission: BrainActionPermission,
  limit: () => EntitlementLimitName | undefined,
): BrainActionDenial | undefined {
  const [leading, ...rest] = reasons.filter(
    (reason): reason is PermissionRefusalReason => reason !== STORAGE_LIMIT_REACHED,
  );
  if (leading !== undefined)
    return { refusal: 'permission', permission, reasons: [leading, ...rest] };
  const reached = limit();
  return reached === undefined ? undefined : { refusal: 'storage', limit: reached };
}

export type BrainActionChoice = readonly [BrainCapabilityAction, ...BrainCapabilityAction[]];

function singleActionDenial(
  inputs: BrainRoleInputs,
  action: BrainCapabilityAction,
): BrainActionDenial | undefined {
  const gate: BrainGate = BRAIN_ACTION_REGISTRY[action];
  return denialOf(gateReasons(inputs, gate), brainActionPermission(action), () =>
    inputs.limits === undefined
      ? undefined
      : blockingStorageRules(inputs.limits, gate)[0]?.storageLimit,
  );
}

export function assertOneBrainActionGate(actions: BrainActionChoice): void {
  const [first, ...rest] = actions;
  const permission = brainActionPermission(first);
  const keptWhileReadOnly = brainActionKeptWhileWorkspaceReadOnly(first);
  for (const action of rest)
    if (
      brainActionPermission(action) !== permission ||
      brainActionKeptWhileWorkspaceReadOnly(action) !== keptWhileReadOnly
    )
      throw new Error(
        `The brain actions ${actions.join(', ')} need the same permission and read-only rule to be declared together`,
      );
}

export type BrainActionStorageCheck =
  | { readonly storageLimit: 'guard'; readonly action: BrainCapabilityAction }
  | { readonly storageLimit: 'write'; readonly anyOf: BrainActionChoice };

export function brainActionDenial(
  inputs: BrainRoleInputs,
  declared: BrainActionStorageCheck,
): BrainActionDenial | undefined {
  switch (declared.storageLimit) {
    case 'guard':
      return singleActionDenial(inputs, declared.action);
    case 'write': {
      const denial = singleActionDenial(inputs, declared.anyOf[0]);
      return denial?.refusal === 'storage' ? undefined : denial;
    }
    default: {
      const unhandled: never = declared;
      throw new Error(`No storage limit check named in ${String(unhandled)}`);
    }
  }
}

interface DocumentActionEntry {
  readonly brainAction: BrainCapabilityAction;
  readonly does: string;
}

const DOCUMENT_ACTION_RULES = {
  edit: { brainAction: 'edit', does: 'edit the document' },
  comment: { brainAction: 'comment', does: 'read and write comments on the document' },
  share: { brainAction: 'share', does: 'manage document sharing' },
} as const satisfies Record<string, DocumentActionEntry>;

export type DocumentCapabilityAction = keyof typeof DOCUMENT_ACTION_RULES;

export const DOCUMENT_ACTIONS = Object.keys(
  DOCUMENT_ACTION_RULES,
) as readonly DocumentCapabilityAction[];

const DOCUMENT_ACTION_PERMISSIONS = Object.fromEntries(
  DOCUMENT_ACTIONS.map((action) => [
    action,
    DocumentPermissionSchema.parse(
      brainActionPermission(DOCUMENT_ACTION_RULES[action].brainAction),
    ),
  ]),
) as { readonly [A in DocumentCapabilityAction]: DocumentPermission };

const DOCUMENT_SCHEMAS = capabilityObjectSchema({
  id: 'Document',
  subject: 'with the document',
  actions: Object.fromEntries(
    DOCUMENT_ACTIONS.map((action) => [
      action,
      `Whether you can ${DOCUMENT_ACTION_RULES[action].does}.`,
    ]),
  ) as Record<DocumentCapabilityAction, string>,
  reasonsFor: (action) => [
    INSUFFICIENT_ROLE,
    DOCUMENT_SHARE_ONLY,
    ...everyActionRules(BRAIN_ACTION_REGISTRY[DOCUMENT_ACTION_RULES[action].brainAction]).map(
      ({ reason }) => reason,
    ),
  ],
  reasons: reasonMeanings('document'),
});

export const DocumentCapabilitiesSchema = DOCUMENT_SCHEMAS;

export type DocumentCapabilityList = z.output<typeof DocumentCapabilitiesSchema>;

export type DocumentCapabilitySource =
  | { readonly kind: 'brain_role'; readonly role: BrainRole }
  | { readonly kind: 'file_share' };

export type DocumentCapabilityInputs = DocumentCapabilitySource & {
  readonly workspaceReadOnly: boolean;
};

export type KnownDocumentCapabilityReason = ReasonOf<'document'>;

export interface DocumentCapability {
  allowed: boolean;
  reasons: KnownDocumentCapabilityReason[];
}

export interface DocumentCapabilityAnswer {
  readonly role: BrainRole;
  readonly capabilities: Record<DocumentCapabilityAction, DocumentCapability>;
}

const FILE_SHARE_ROLE = 'viewer' satisfies BrainRole;

function documentGateReasons(
  inputs: DocumentCapabilityInputs,
  gate: BrainGate,
): readonly KnownDocumentCapabilityReason[] {
  if (inputs.kind === 'brain_role')
    return roleBlockingReasons(inputs.role, inputs.workspaceReadOnly, gate);
  return [DOCUMENT_SHARE_ONLY, ...readOnlyReasons(inputs.workspaceReadOnly, gate)];
}

export function documentCapabilities(inputs: DocumentCapabilityInputs): DocumentCapabilityAnswer {
  return {
    role: inputs.kind === 'brain_role' ? inputs.role : FILE_SHARE_ROLE,
    capabilities: Object.fromEntries(
      DOCUMENT_ACTIONS.map((action) => {
        const reasons = [
          ...documentGateReasons(
            inputs,
            BRAIN_ACTION_GATES[DOCUMENT_ACTION_RULES[action].brainAction],
          ),
        ];
        return [action, { allowed: reasons.length === 0, reasons }];
      }),
    ) as Record<DocumentCapabilityAction, DocumentCapability>,
  };
}

export function documentActionPermission(action: DocumentCapabilityAction): DocumentPermission {
  return DOCUMENT_ACTION_PERMISSIONS[action];
}

export function documentActionDenial(
  inputs: DocumentCapabilityInputs,
  action: DocumentCapabilityAction,
): BrainActionDenial | undefined {
  return denialOf(
    documentGateReasons(inputs, BRAIN_ACTION_GATES[DOCUMENT_ACTION_RULES[action].brainAction]),
    documentActionBrainPermission(action),
    () => undefined,
  );
}

export function documentActionBrainPermission(
  action: DocumentCapabilityAction,
): BrainActionPermission {
  return brainActionPermission(DOCUMENT_ACTION_RULES[action].brainAction);
}

export function readDocumentCapabilities(
  capabilities: Capabilities<DocumentCapabilityAction>,
): Capabilities<DocumentCapabilityAction> {
  return readCapabilities(DOCUMENT_ACTIONS, capabilities);
}

export function documentActionReasons(
  inputs: DocumentCapabilityInputs,
  actions: readonly BrainAction[],
): KnownDocumentCapabilityReason[] {
  return inReasonOrder(
    new Set(actions.flatMap((action) => documentGateReasons(inputs, BRAIN_ACTION_GATES[action]))),
  );
}

export function documentPermissionReasons(
  inputs: DocumentCapabilityInputs,
  permission: DocumentPermission,
): KnownDocumentCapabilityReason[] {
  const gate = permissionGate(permission);
  return gate === undefined ? [] : inReasonOrder(new Set(documentGateReasons(inputs, gate)));
}

export type KnownActionRefusalReason = KnownBrainCapabilityReason | KnownDocumentCapabilityReason;

export function brainRefusalReasons(sentWith: string) {
  return z
    .array(z.string().min(1))
    .min(1)
    .meta({
      description: `Why the action is not allowed, your access first, as \`BrainCapabilities\` and \`DocumentCapabilities\` explain. Sent with ${sentWith}.`,
    });
}

export const BrainRefusalReasonsSchema = brainRefusalReasons('`reason` set to `permission`');

export type StorageRefusalReason = ReasonOf<'storageRefusal'>;

export const STORAGE_REFUSAL_REASONS: readonly StorageRefusalReason[] =
  reasonsCarriedBy('storageRefusal');

export function storageRefusalData<const Reason extends StorageRefusalReason>(
  reason: Reason,
): { readonly reason: Reason; readonly reasons: [Reason] } {
  return { reason, reasons: [reason] };
}

export const StorageRefusalReasonsSchema = z
  .array(z.string().min(1))
  .min(1)
  .meta({
    description: `The \`507\` storage reason: ${Object.entries(reasonMeanings('storageRefusal'))
      .map(([reason, meaning]) => `\`${reason}\`: ${meaning}`)
      .join(' ')}`,
  });

const RefusalReasonsDataSchema = z.object({
  reasons: z.array(z.unknown()).optional().catch(undefined),
});

export type KnownCapabilityReason = CapabilityReason;

export function blockedOnlyBy(
  reasons: readonly unknown[] | undefined,
  reason: KnownCapabilityReason,
): boolean {
  return reasons?.length === 1 && reasons[0] === reason;
}

export function refusalBlockedOnlyBy(data: unknown, reason: KnownBrainCapabilityReason): boolean {
  const parsed = RefusalReasonsDataSchema.safeParse(data);
  return parsed.success && blockedOnlyBy(parsed.data.reasons, reason);
}

const LAST_OWNER = 'last_owner' satisfies ReasonOf<'workspaceMember' | 'brainMember'>;
const SELF = 'self' satisfies ReasonOf<'workspaceMember'>;
const MEMBER_REMOVED = 'member_removed' satisfies ReasonOf<'workspaceMember'>;

export const MEMBER_ACTIONS = ['changeRole', 'remove'] as const;

export type MemberCapabilityAction = (typeof MEMBER_ACTIONS)[number];

export type MemberCapability<Role extends string, Reason extends string> = {
  changeRole: { allowed: boolean; reasons: Reason[]; assignableRoles: Role[] };
  remove: { allowed: boolean; reasons: Reason[] };
};

function memberCapabilityAnswer<Role extends string, Reason extends string>(
  assignableRoles: Role[],
  blocked: { readonly [A in MemberCapabilityAction]: readonly Reason[] },
): { capabilities: MemberCapability<Role, Reason> } {
  return {
    capabilities: {
      changeRole: {
        allowed: blocked.changeRole.length === 0,
        reasons: [...blocked.changeRole],
        assignableRoles,
      },
      remove: { allowed: blocked.remove.length === 0, reasons: [...blocked.remove] },
    },
  };
}

function memberCapabilitySchemas<const Role extends string>(subject: {
  readonly id: string;
  readonly actions: { readonly [A in MemberCapabilityAction]: string };
  readonly meanings: Readonly<Record<string, string>>;
  readonly reasonsFor: (action: MemberCapabilityAction) => readonly string[];
  readonly roles: readonly [Role, ...Role[]];
  readonly assignable: string;
}) {
  return capabilityObjectSchemaWith({
    id: subject.id,
    subject: 'for this member',
    actions: subject.actions,
    reasons: subject.meanings,
    reasonsFor: subject.reasonsFor,
    extended: 'changeRole',
    fields: {
      assignableRoles: z.array(responseEnum(subject.roles)).meta({
        description: `${subject.assignable} Empty when \`allowed\` is \`false\`.`,
      }),
    },
    refused: { assignableRoles: [] },
    agrees: {
      check: (entry) => entry.allowed === entry.assignableRoles.length > 0,
      message: 'changeRole is allowed exactly when it has a role to assign',
    },
  });
}

export function readMemberCapabilities(
  capabilities: Capabilities<MemberCapabilityAction>,
): Capabilities<MemberCapabilityAction> {
  return readCapabilities(MEMBER_ACTIONS, capabilities);
}

export function assignableRolesOf<Role extends string>(capabilities: {
  readonly changeRole: { readonly assignableRoles: readonly Role[] };
}): readonly Role[] {
  return capabilities.changeRole.assignableRoles;
}

export type KnownWorkspaceMemberCapabilityReason = ReasonOf<'workspaceMember'>;

const WORKSPACE_MEMBER_SCHEMAS = memberCapabilitySchemas({
  id: 'WorkspaceMember',
  actions: {
    changeRole:
      'Whether you can change this person’s workspace role with `workspaces_members_update`.',
    remove: 'Whether you can remove this person with `workspaces_members_remove`.',
  },
  meanings: reasonMeanings('workspaceMember'),
  reasonsFor: (action) =>
    action === 'changeRole'
      ? [INSUFFICIENT_ROLE, MEMBER_REMOVED, MEMBERSHIP_PENDING, LAST_OWNER]
      : [INSUFFICIENT_ROLE, MEMBER_REMOVED, MEMBERSHIP_PENDING, SELF],
  roles: WORKSPACE_ROLES,
  assignable:
    'Roles you can assign with `workspaces_members_update`, excluding the current role. The update checks your permissions again and ensures the workspace keeps an Owner.',
});

export const WorkspaceMemberCapabilitiesSchema = WORKSPACE_MEMBER_SCHEMAS;

export type WorkspaceMemberCapabilityList = z.output<typeof WorkspaceMemberCapabilitiesSchema>;

export interface WorkspaceMemberCapabilityFacts {
  readonly roster: readonly WorkspaceRosterEntry[];
  readonly actorUserId: string;
  readonly userId: string;
  readonly authority: WorkspaceMemberAuthority;
  readonly recordedRoles: readonly WorkspaceRole[];
  readonly seated: boolean;
  readonly membershipChangeUnsettled: boolean;
}

export interface WorkspaceMemberCapabilityAnswer {
  readonly capabilities: MemberCapability<WorkspaceRole, KnownWorkspaceMemberCapabilityReason>;
}

interface MemberChangeFields<Role extends string> {
  readonly changeRole: { readonly role: Role };
  readonly remove: Readonly<Record<never, never>>;
}

export type MemberChange<Role extends string> = {
  readonly [Action in MemberCapabilityAction]: {
    readonly action: Action;
  } & MemberChangeFields<Role>[Action];
}[MemberCapabilityAction];

export type WorkspaceMemberChangeDenial =
  | { readonly reason: typeof INSUFFICIENT_ROLE; readonly missing: WorkspaceMemberPermission }
  | {
      readonly reason: typeof MEMBERSHIP_PENDING;
      readonly applying: 'membershipChange' | 'addition';
    }
  | {
      readonly reason: Exclude<
        KnownWorkspaceMemberCapabilityReason,
        typeof INSUFFICIENT_ROLE | typeof MEMBERSHIP_PENDING
      >;
    };

export const WORKSPACE_MEMBER_REFUSAL_STATUSES = {
  insufficient_role: 403,
  self: 400,
  member_removed: 409,
  last_owner: 409,
  membership_pending: 503,
} as const satisfies Record<KnownWorkspaceMemberCapabilityReason, 400 | 403 | 409 | 503>;

const WORKSPACE_MEMBER_CALLER_CHECKS = ['membershipChangePending', 'callerAuthority'] as const;

const WORKSPACE_MEMBER_PERSON_CHECKS = [
  'ownerAuthority',
  'removed',
  'pendingAddition',
  'self',
  'newOwnerAuthority',
  'lastOwner',
] as const;

const WORKSPACE_MEMBER_DECIDED_CHECKS = [
  ...WORKSPACE_MEMBER_CALLER_CHECKS,
  ...WORKSPACE_MEMBER_PERSON_CHECKS,
] as const;

type WorkspaceMemberDecidedCheck = (typeof WORKSPACE_MEMBER_DECIDED_CHECKS)[number];

type WorkspaceMemberChangeOf<Action extends MemberCapabilityAction> = Extract<
  MemberChange<WorkspaceRole>,
  { readonly action: Action }
>;

type WorkspaceMemberCallerFacts = Pick<
  WorkspaceMemberCapabilityFacts,
  'authority' | 'membershipChangeUnsettled'
>;

export function holdsOnlyWorkspaceRole(
  facts: Pick<WorkspaceMemberCapabilityFacts, 'roster' | 'userId'>,
  role: WorkspaceRole,
): boolean {
  const held = facts.roster.filter((entry) => entry.userId === facts.userId);
  return held.length === 1 && held[0]?.role === role;
}

function heldWorkspaceRoles(facts: WorkspaceMemberCapabilityFacts): readonly WorkspaceRole[] {
  const listed = facts.roster
    .filter((entry) => entry.userId === facts.userId)
    .map((entry) => entry.role);
  return listed.length > 0 ? listed : facts.recordedRoles;
}

const MISSING_OWNER_AUTHORITY = {
  reason: INSUFFICIENT_ROLE,
  missing: 'can_remove_owners',
} as const satisfies WorkspaceMemberChangeDenial;

type WorkspaceMemberRule<Input extends readonly unknown[]> = (
  ...input: Input
) => WorkspaceMemberChangeDenial | undefined;

const WORKSPACE_MEMBER_CALLER_RULES: {
  readonly [C in (typeof WORKSPACE_MEMBER_CALLER_CHECKS)[number]]: WorkspaceMemberRule<
    [WorkspaceMemberCallerFacts]
  >;
} = {
  membershipChangePending: (caller) =>
    caller.membershipChangeUnsettled
      ? { reason: MEMBERSHIP_PENDING, applying: 'membershipChange' }
      : undefined,
  callerAuthority: (caller) =>
    caller.authority.canManageMembers
      ? undefined
      : { reason: INSUFFICIENT_ROLE, missing: 'can_manage_members' },
};

type WorkspaceMemberStandingCheck =
  | (typeof WORKSPACE_MEMBER_CALLER_CHECKS)[number]
  | 'ownerAuthority'
  | 'removed'
  | 'pendingAddition';

export type WorkspaceMemberActionRules<Action extends MemberCapabilityAction> = {
  readonly [C in WorkspaceMemberStandingCheck]: WorkspaceMemberRule<
    [WorkspaceMemberCapabilityFacts, WorkspaceMemberChangeOf<Action>]
  >;
} & {
  readonly [C in Exclude<
    WorkspaceMemberDecidedCheck,
    WorkspaceMemberStandingCheck
  >]?: WorkspaceMemberRule<[WorkspaceMemberCapabilityFacts, WorkspaceMemberChangeOf<Action>]>;
};

const WORKSPACE_MEMBER_STANDING_RULES: {
  readonly [C in WorkspaceMemberStandingCheck]: WorkspaceMemberRule<
    [WorkspaceMemberCapabilityFacts]
  >;
} = {
  ...WORKSPACE_MEMBER_CALLER_RULES,
  ownerAuthority: (facts) =>
    heldWorkspaceRoles(facts).includes('owner') && !facts.authority.canRemoveOwners
      ? MISSING_OWNER_AUTHORITY
      : undefined,
  removed: (facts) => (facts.seated ? undefined : { reason: MEMBER_REMOVED }),
  pendingAddition: (facts) =>
    facts.roster.some((entry) => entry.userId === facts.userId)
      ? undefined
      : { reason: MEMBERSHIP_PENDING, applying: 'addition' },
};

const WORKSPACE_MEMBER_RULES: {
  readonly [Action in MemberCapabilityAction]: WorkspaceMemberActionRules<Action>;
} = {
  changeRole: {
    ...WORKSPACE_MEMBER_STANDING_RULES,
    newOwnerAuthority: (facts, change) =>
      change.role === 'owner' &&
      !holdsOnlyWorkspaceRole(facts, 'owner') &&
      !facts.authority.canRemoveOwners
        ? MISSING_OWNER_AUTHORITY
        : undefined,
    lastOwner: (facts, change) =>
      change.role === 'owner' ||
      holdsOnlyWorkspaceRole(facts, change.role) ||
      facts.roster.some((entry) => entry.userId !== facts.userId && entry.role === 'owner')
        ? undefined
        : { reason: LAST_OWNER },
  },
  remove: {
    ...WORKSPACE_MEMBER_STANDING_RULES,
    self: (facts) => (facts.actorUserId === facts.userId ? { reason: SELF } : undefined),
  },
};

export function workspaceMemberCallerDenial(
  caller: WorkspaceMemberCallerFacts,
): WorkspaceMemberChangeDenial | undefined {
  for (const check of WORKSPACE_MEMBER_CALLER_CHECKS) {
    const denial = WORKSPACE_MEMBER_CALLER_RULES[check](caller);
    if (denial !== undefined) return denial;
  }
  return undefined;
}

function workspaceMemberCheckDenial(
  check: WorkspaceMemberDecidedCheck,
  facts: WorkspaceMemberCapabilityFacts,
  change: MemberChange<WorkspaceRole>,
): WorkspaceMemberChangeDenial | undefined {
  switch (change.action) {
    case 'changeRole':
      return WORKSPACE_MEMBER_RULES.changeRole[check]?.(facts, change);
    case 'remove':
      return WORKSPACE_MEMBER_RULES.remove[check]?.(facts, change);
    default: {
      const unhandled: never = change;
      throw new Error(
        `No member rules decide the action ${String((unhandled as { readonly action: unknown }).action)}`,
      );
    }
  }
}

export function workspaceMemberChangeDenial(
  facts: WorkspaceMemberCapabilityFacts,
  change: MemberChange<WorkspaceRole>,
): WorkspaceMemberChangeDenial | undefined {
  for (const check of WORKSPACE_MEMBER_DECIDED_CHECKS) {
    const denial = workspaceMemberCheckDenial(check, facts, change);
    if (denial !== undefined) return denial;
  }
  return undefined;
}

function deniedFor<Reason extends string>(
  denial: { readonly reason: Reason } | undefined,
): Reason[] {
  return denial === undefined ? [] : [denial.reason];
}

export function workspaceMemberCapabilities(
  facts: WorkspaceMemberCapabilityFacts,
): WorkspaceMemberCapabilityAnswer {
  const roleChanges = WORKSPACE_ROLES.map((role) => ({
    role,
    unchanged: holdsOnlyWorkspaceRole(facts, role),
    refused: deniedFor(workspaceMemberChangeDenial(facts, { action: 'changeRole', role })),
  }));
  return memberCapabilityAnswer(
    ...memberRoleAnswer(
      roleChanges,
      deniedFor(workspaceMemberChangeDenial(facts, { action: 'remove' })),
    ),
  );
}

interface MemberRoleChange<Role extends string, Reason extends string> {
  readonly role: Role;
  readonly unchanged: boolean;
  readonly refused: readonly Reason[];
}

function memberRoleAnswer<Role extends string, Reason extends KnownCapabilityReason>(
  roleChanges: readonly MemberRoleChange<Role, Reason>[],
  removal: readonly Reason[],
): [Role[], { readonly [A in MemberCapabilityAction]: readonly Reason[] }] {
  const assignableRoles = roleChanges
    .filter(({ refused, unchanged }) => refused.length === 0 && !unchanged)
    .map(({ role }) => role);
  const roleChange = new Set(roleChanges.flatMap(({ refused }) => refused));
  return [
    assignableRoles,
    {
      changeRole: assignableRoles.length > 0 ? [] : inReasonOrder(roleChange),
      remove: removal,
    },
  ];
}

export type KnownBrainMemberCapabilityReason = ReasonOf<'brainMember'>;

export type KnownBrainMemberRefusalReason = Exclude<
  KnownBrainMemberCapabilityReason,
  'no_named_role'
>;

const NO_NAMED_ROLE = 'no_named_role' satisfies KnownBrainMemberCapabilityReason;

const BRAIN_MEMBER_SCHEMAS = memberCapabilitySchemas({
  id: 'BrainMember',
  actions: {
    changeRole: 'Whether you can change this person’s brain role with `brains_members_update`.',
    remove: 'Whether you can remove this person’s role with `brains_members_remove`.',
  },
  meanings: reasonMeanings('brainMember'),
  reasonsFor: () => [INSUFFICIENT_ROLE, LAST_OWNER, NO_NAMED_ROLE],
  roles: BRAIN_ROLES,
  assignable:
    'Roles you can assign with `brains_members_update`, excluding the current role. The update checks your permissions again and ensures the brain keeps an Owner.',
});

export const BrainMemberCapabilitiesSchema = BRAIN_MEMBER_SCHEMAS;

export type BrainMemberCapabilityList = z.output<typeof BrainMemberCapabilitiesSchema>;

export type BrainMemberCapabilityFacts = {
  readonly roster: readonly BrainAssignment[];
  readonly member: BrainAssignment;
} & (
  | { readonly callerCapabilities: BrainCapabilities; readonly callerRole?: never }
  | { readonly callerRole: BrainRole; readonly callerCapabilities?: never }
);

export interface BrainMemberCapabilityAnswer {
  readonly capabilities: MemberCapability<BrainRole, KnownBrainMemberCapabilityReason>;
}

function brainMemberChange(change: MemberChange<BrainRole>): BrainMemberChange {
  return change.action === 'remove' ? { kind: 'remove' } : { kind: 'update', role: change.role };
}

export type BrainMemberChangeDenial =
  | { readonly reason: typeof INSUFFICIENT_ROLE; readonly permission: BrainMemberChangePermission }
  | { readonly reason: typeof LAST_OWNER };

export const BRAIN_MEMBER_REFUSAL_STATUSES = {
  insufficient_role: 403,
  last_owner: 409,
} as const satisfies Record<KnownBrainMemberRefusalReason, 403 | 409>;

export function brainMemberChangeDenial(
  facts: BrainMemberCapabilityFacts,
  change: MemberChange<BrainRole>,
): BrainMemberChangeDenial | undefined {
  const { member, roster } = facts;
  const decided = brainMemberChange(change);
  const permission = brainMemberChangePermission(member.role, decided);
  const capabilities = facts.callerCapabilities ?? brainRoleCapabilities(facts.callerRole);
  if (!grantsBrainPermission(capabilities, permission))
    return { reason: INSUFFICIENT_ROLE, permission };
  const others = roster.filter((entry) => entry.userId !== member.userId);
  const after =
    decided.kind === 'remove' ? others : [...others, { userId: member.userId, role: decided.role }];
  return losesLastBrainOwner(roster, after) ? { reason: LAST_OWNER } : undefined;
}

export function brainMemberWithoutNamedRoleCapabilities(): BrainMemberCapabilityAnswer {
  return memberCapabilityAnswer<BrainRole, KnownBrainMemberCapabilityReason>([], {
    changeRole: [NO_NAMED_ROLE],
    remove: [NO_NAMED_ROLE],
  });
}

export function brainMemberCapabilities(
  facts: BrainMemberCapabilityFacts,
): BrainMemberCapabilityAnswer {
  const roleChanges = BrainRoleSchema.options
    .filter((role) => role !== facts.member.role)
    .map((role) => ({
      role,
      unchanged: false,
      refused: deniedFor(brainMemberChangeDenial(facts, { action: 'changeRole', role })),
    }));
  return memberCapabilityAnswer(
    ...memberRoleAnswer(
      roleChanges,
      deniedFor(brainMemberChangeDenial(facts, { action: 'remove' })),
    ),
  );
}

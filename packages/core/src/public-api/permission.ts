import type * as z from 'zod';
import type { LocalEndpointState } from '../local-api/endpoint.ts';
import type { BrainActionPermission } from './brain-permissions.ts';
import {
  assertOneBrainActionGate,
  BRAIN_MEMBER_REFUSAL_STATUSES,
  type BrainActionChoice,
  type BrainActionStorageCheck,
  type BrainCapabilityAction,
  brainActionKeptWhileWorkspaceReadOnly,
  brainActionLimits,
  brainActionPermission,
  DOCUMENT_SHARE_ONLY,
  type DocumentCapabilityAction,
  documentActionBrainPermission,
  documentActionPermission,
  type KnownBrainMemberRefusalReason,
  type KnownWorkspaceMemberCapabilityReason,
  type MemberCapabilityAction,
  STORAGE_LIMIT_REACHED,
  WORKSPACE_MEMBER_REFUSAL_STATUSES,
} from './capabilities.ts';
import { declaredScope, scopeAnswerText } from './declared-scope.ts';
import type { DocumentPermission } from './document-permissions.ts';
import { CAUSES, type CauseCode } from './errors/causes/index.ts';
import type { ReasonOf } from './reasons.ts';
import {
  type WorkspaceCapabilityAction,
  type WorkspacePermission,
  workspaceActionPermission,
  workspaceActionRules,
} from './workspace-capabilities.ts';
import type { EntitlementLimitName } from './workspace-entitlement-state.ts';

type WorkspaceRelationRef<R extends WorkspacePermission = WorkspacePermission> = {
  readonly object: 'workspace';
  readonly relation: R;
};

type BrainMembership = {
  readonly kind: 'brain-membership';
  readonly workspace: WorkspaceRelationRef<'can_discover'>;
  readonly brain: { readonly object: 'brain'; readonly relation: 'member' };
};

type FileInvitationMutation = {
  readonly workspace: WorkspaceRelationRef<'can_discover'>;
  readonly document: { readonly object: 'document'; readonly relation: 'can_share' };
};

type WorkspaceActionRequirement = {
  readonly kind: 'action';
  readonly resource: 'workspace';
  readonly action: WorkspaceCapabilityAction;
  readonly permission: WorkspaceRelationRef;
  readonly workspaceFrom?: 'invitation.workspaceId';
  readonly eachSelectedBrain?: { readonly object: 'brain'; readonly relation: 'can_share' };
  readonly replay?: ReplayAdmission;
  readonly sender?: {
    readonly admitted: true;
    readonly permission: WorkspaceRelationRef<'can_discover'>;
    readonly identity: 'invitation.inviterId';
    readonly because: string;
  };
};

type ReplayAdmission = { readonly admitted: true; readonly because: string };

type WorkspaceRelationRequirement = {
  readonly kind: 'workspace-relation';
  readonly requirement: WorkspaceRelationRef;
};

export type WorkspaceRequirementChoice = WorkspaceActionRequirement | WorkspaceRelationRequirement;

type WorkspaceRequirementByInput = {
  readonly kind: 'action-by-input';
  readonly resource: 'workspace';
  readonly input: string;
  readonly byValue: Readonly<Record<string, WorkspaceRequirementChoice>>;
  readonly whenAbsent?: WorkspaceRequirementChoice;
  readonly brainSharer?: BrainSharerAdmission;
};

type BrainSharerAdmission = {
  readonly admitted: true;
  readonly input: 'brainId';
  readonly brain: { readonly object: 'brain'; readonly relation: 'can_share' };
  readonly because: string;
};

export function requirementForInput(
  requirement: WorkspaceRequirementByInput,
  value: unknown,
): WorkspaceRequirementChoice {
  const chosen =
    value === undefined
      ? requirement.whenAbsent
      : typeof value === 'string' && Object.hasOwn(requirement.byValue, value)
        ? requirement.byValue[value]
        : undefined;
  if (chosen === undefined)
    throw new Error(
      `No workspace requirement is declared for ${requirement.input}=${String(value)}`,
    );
  return chosen;
}

export function selectableRequirements(
  requirement: WorkspaceRequirementByInput,
): WorkspaceRequirementChoice[] {
  return [
    ...Object.values(requirement.byValue),
    ...(requirement.whenAbsent === undefined ? [] : [requirement.whenAbsent]),
  ];
}

type BrainActionRequirement = {
  readonly kind: 'action';
  readonly resource: 'brain';
  readonly workspace: WorkspaceRelationRef<'can_discover'>;
  readonly permission: { readonly object: 'brain'; readonly relation: BrainActionPermission };
} & (
  | (Extract<BrainActionStorageCheck, { storageLimit: 'guard' }> & { readonly replay?: never })
  | (Extract<BrainActionStorageCheck, { storageLimit: 'write' }> & {
      readonly replay?: ReplayAdmission;
    })
);

export type MemberResource = 'workspace' | 'brain';

type MemberActionAuthority = {
  readonly workspace: {
    readonly workspace: WorkspaceRelationRef<'can_manage_members'>;
    readonly additionallyWhenOwnerInvolved: WorkspaceRelationRef<'can_remove_owners'>;
  };
  readonly brain: {
    readonly workspace: WorkspaceRelationRef<'can_discover'>;
    readonly brain: { readonly object: 'brain'; readonly relation: 'can_share' };
    readonly additionallyWhenOwnerInvolved: {
      readonly object: 'brain';
      readonly relation: 'can_manage_owners';
    };
  };
};

type MemberActionRequirement = {
  [Resource in MemberResource]: {
    readonly kind: 'member-action';
    readonly resource: Resource;
    readonly action: MemberCapabilityAction;
    readonly target: 'userId';
    readonly authority: MemberActionAuthority[Resource];
    readonly replay?: ReplayAdmission;
  };
}[MemberResource];

export type CommentAuthorship = 'thread' | 'message';

type CommentAuthorRequirement = {
  readonly agentActsForPerson: true;
  readonly refusal: {
    readonly status: 403;
    readonly code: 'NOT_AUTHOR';
  };
};

type PendingBrainCreator = {
  readonly identity: 'brain.createdBy';
  readonly whileStatus: 'pending';
};

type FailedBrainCreator = {
  readonly identity: 'brain.createdBy';
  readonly whileStatus: 'failed';
};

type ReopeningBrainOwner = {
  readonly identity: 'accountDeletion.userId';
  readonly whileStatus: 'reopening';
};

type WorkspaceBrainList = {
  readonly kind: 'workspace-brain-list';
  readonly workspace: WorkspaceRelationRef<'can_discover'>;
  readonly eachReturnedBrain: { readonly object: 'brain'; readonly relation: 'member' };
  readonly pendingCreator: PendingBrainCreator;
  readonly reopeningOwner: ReopeningBrainOwner;
};

type BrainRelation = {
  readonly kind: 'brain-relation';
  readonly workspace: WorkspaceRelationRef<'can_discover'>;
  readonly brain: { readonly object: 'brain'; readonly relation: BrainActionPermission };
};

export type PublicApiPermissionRequirement =
  | { readonly kind: 'authenticated-account' }
  | {
      readonly kind: 'embedded-media-read';
      readonly brainMember: BrainRelation;
      readonly sharedDocument: { readonly object: 'document'; readonly relation: 'can_view' };
    }
  | WorkspaceRelationRequirement
  | WorkspaceActionRequirement
  | WorkspaceRequirementByInput
  | {
      readonly kind: 'invitation-kinds';
      readonly workspace: Extract<
        PublicApiPermissionRequirement,
        { kind: 'action' | 'action-by-input' }
      >;
      readonly document: FileInvitationMutation;
    }
  | BrainActionRequirement
  | {
      readonly kind: 'action';
      readonly resource: 'document';
      readonly action: DocumentCapabilityAction;
      readonly permission: { readonly object: 'document'; readonly relation: DocumentPermission };
      readonly authorOnly?: CommentAuthorRequirement;
    }
  | BrainRelation
  | {
      readonly kind: 'document-relation';
      readonly whenDeleted?: BrainRelation;
      readonly document: { readonly object: 'document'; readonly relation: DocumentPermission };
    }
  | {
      readonly kind: 'document-access-removal';
      readonly self: { readonly object: 'document'; readonly relation: 'can_view' };
      readonly other: { readonly object: 'document'; readonly relation: 'can_share' };
    }
  | {
      readonly kind: 'document-comment-list';
      readonly targetedDocument: { readonly object: 'document'; readonly relation: 'can_comment' };
      readonly unscopedBrain: BrainRelation;
    }
  | BrainMembership
  | {
      readonly kind: 'brain-transfer';
      readonly brain: BrainRelation;
      readonly target: WorkspaceRelationRef<'can_create_brains'>;
    }
  | {
      readonly kind: 'brain-reader';
      readonly member: BrainMembership;
      readonly pendingCreator: PendingBrainCreator & {
        readonly workspace: WorkspaceRelationRef<'can_discover'>;
      };
      readonly reopeningOwner: ReopeningBrainOwner & {
        readonly workspace: WorkspaceRelationRef<'can_discover'>;
      };
      readonly failedCreator?: FailedBrainCreator & {
        readonly workspace: WorkspaceRelationRef<'can_discover'>;
      };
    }
  | WorkspaceBrainList
  | {
      readonly kind: 'invitation-recipient';
      readonly email: 'verified-match';
    }
  | {
      readonly kind: 'invitation-acceptance';
      readonly recipient: 'verified-email-match';
      readonly workspace: {
        readonly inviterWhenPending: WorkspaceRelationRef<'can_manage_members'>;
        readonly memberInvitationInviterWhenPending: WorkspaceRelationRef<'can_invite_members'>;
        readonly eachSelectedBrain: {
          readonly object: 'brain';
          readonly relation: 'can_share';
        };
      };
      readonly document: {
        readonly token: 'none';
        readonly inviterWhenPending: {
          readonly object: 'document';
          readonly relation: 'can_share';
        };
      };
    }
  | { readonly kind: 'company-email-domain'; readonly email: 'google-workspace-domain-approved' }
  | MemberActionRequirement
  | {
      readonly kind: 'workspace-departure';
      readonly asMember: WorkspaceRelationRef<'can_discover'>;
      readonly asGuest: { readonly object: 'workspace'; readonly relation: 'guest' };
    }
  | {
      readonly kind: 'upload-uploader';
      readonly membership: BrainMembership | BrainRelation;
      readonly identity: 'upload.uploadedBy';
    }
  | {
      readonly kind: 'brain-import-creator';
      readonly membership: BrainRelation;
      readonly identity: 'bootstrap.initialMembership.active-owner-subject';
    }
  | { readonly kind: 'local-server'; readonly admission: LocalServerAdmission }
  | { readonly kind: 'local-endpoint'; readonly states: readonly LocalEndpointState[] };

export type LocalServerAdmission = 'ingress' | 'loopback' | 'managed-instance';

export function isLocalContractPermission(permission: PublicApiPermission): boolean {
  const kind = permission.requires?.kind;
  return kind === 'local-server' || kind === 'local-endpoint';
}

export type PublicApiPermission =
  | {
      readonly requires: PublicApiPermissionRequirement;
      readonly text: string;
      readonly exempt?: never;
    }
  | { readonly exempt: string; readonly requires?: never; readonly text?: never };

export const brainMembership = {
  kind: 'brain-membership',
  workspace: { object: 'workspace', relation: 'can_discover' },
  brain: { object: 'brain', relation: 'member' },
} as const satisfies PublicApiPermissionRequirement;

export const brainGrantOrPendingCreatorPermission = {
  requires: {
    kind: 'brain-reader',
    member: brainMembership,
    pendingCreator: {
      workspace: { object: 'workspace', relation: 'can_discover' },
      identity: 'brain.createdBy',
      whileStatus: 'pending',
    },
    reopeningOwner: {
      workspace: { object: 'workspace', relation: 'can_discover' },
      identity: 'accountDeletion.userId',
      whileStatus: 'reopening',
    },
  },
  text: 'Requires `can_discover` on the workspace and access to the brain. Without brain access, even workspace Owners and Admins receive `404`. Only the creator can read a `pending` brain. During `reopening`, only the returning account has access.',
} as const satisfies PublicApiPermission;

export const brainGetPermission = {
  requires: {
    ...brainGrantOrPendingCreatorPermission.requires,
    failedCreator: {
      workspace: { object: 'workspace', relation: 'can_discover' },
      identity: 'brain.createdBy',
      whileStatus: 'failed',
    },
  },
  text: `${brainGrantOrPendingCreatorPermission.text} Only the creator can read a brain with status \`failed\`.`,
} as const satisfies PublicApiPermission;

export const PERMISSIONS_HEADING = '### Required permissions';

export function renderPermissionDescription(
  description: string,
  permission: PublicApiPermission,
): string {
  const text =
    permission.exempt === undefined
      ? permission.text
      : `No authentication required. ${permission.exempt}`;
  const scope = scopeAnswerText(declaredScope(permission));
  return `${description}\n\n${PERMISSIONS_HEADING}\n\n${text}${scope === undefined ? '' : `\n\n${scope}`}`;
}

export function brainRelationAction(permission: BrainActionPermission) {
  return {
    kind: 'brain-relation',
    workspace: { object: 'workspace', relation: 'can_discover' },
    brain: { object: 'brain', relation: permission },
  } as const satisfies PublicApiPermissionRequirement;
}

export const brainTransfer = {
  kind: 'brain-transfer',
  brain: brainRelationAction('can_delete'),
  target: { object: 'workspace', relation: 'can_create_brains' },
} as const satisfies PublicApiPermissionRequirement;

export function documentAction(permission: DocumentPermission) {
  return {
    kind: 'document-relation',
    document: { object: 'document', relation: permission },
  } as const satisfies PublicApiPermissionRequirement;
}

const MEMBERSHIP_PENDING = 'membership_pending' satisfies ReasonOf<'workspace'>;

function listed(values: readonly string[]): string {
  return values.map((value) => `\`${value}\``).join(' or ');
}

function refusalCauseCode(reason: string): CauseCode {
  const code = (Object.keys(CAUSES) as CauseCode[]).find(
    (candidate) => CAUSES[candidate].legacyReason === reason,
  );
  if (code === undefined) throw new Error(`No error code answers the refusal reason ${reason}`);
  return code;
}

export interface WorkspaceActionOptions {
  readonly replayAdmittedBecause?: string;
  readonly workspaceFrom?: 'invitation.workspaceId';
  readonly eachSelectedBrain?: true;
  readonly senderAdmittedBecause?: string;
}

export function workspaceAction<const Action extends WorkspaceCapabilityAction>(
  entry: { readonly name: Action },
  text: string,
  options: WorkspaceActionOptions = {},
) {
  const { name: action } = entry;
  const relation = workspaceActionPermission(action);
  const actionRules = workspaceActionRules(action);
  const refusing = actionRules
    .filter(({ reason }) => reason !== MEMBERSHIP_PENDING)
    .map(({ reason }) => reason);
  const conflicts =
    refusing.length === 0
      ? ''
      : ` Refuses with ${listed(refusing.map(refusalCauseCode))}.${refusing.includes('plan_limit') ? ' A `PLAN_LIMIT` response includes `data.limit` and `data.maximum`.' : ''}`;
  const replay =
    options.replayAdmittedBecause === undefined
      ? ''
      : ` For retries, ${options.replayAdmittedBecause}`;
  const sender =
    options.senderAdmittedBecause === undefined
      ? ''
      : ` The sender only needs \`can_discover\`. Specifically, ${options.senderAdmittedBecause}`;
  const brains =
    options.eachSelectedBrain === true ? ' You also need `can_share` on each selected brain.' : '';
  const target =
    options.workspaceFrom === 'invitation.workspaceId'
      ? 'the invitation’s workspace'
      : 'the specified workspace';
  const description: string = `Requires \`${relation}\` on ${target} (capability \`${action}\`).${brains}${sender}${conflicts}${replay} ${text}`;
  return {
    requires: {
      kind: 'action',
      resource: 'workspace',
      action,
      permission: { object: 'workspace', relation },
      ...(options.workspaceFrom === undefined ? {} : { workspaceFrom: options.workspaceFrom }),
      ...(options.eachSelectedBrain === true
        ? { eachSelectedBrain: { object: 'brain', relation: 'can_share' } }
        : {}),
      ...(options.replayAdmittedBecause === undefined
        ? {}
        : { replay: { admitted: true, because: options.replayAdmittedBecause } }),
      ...(options.senderAdmittedBecause === undefined
        ? {}
        : {
            sender: {
              admitted: true,
              permission: { object: 'workspace', relation: 'can_discover' },
              identity: 'invitation.inviterId',
              because: options.senderAdmittedBecause,
            },
          }),
    },
    text: description,
  } as const satisfies PublicApiPermission;
}

type WorkspaceChoicePermission = {
  readonly requires: WorkspaceRequirementChoice;
  readonly text: string;
};

type PresentValue<I, K extends keyof I> = Exclude<I[K], undefined>;

export type SelectableInputField<I> = {
  [K in keyof I]-?: [PresentValue<I, K>] extends [never]
    ? never
    : string extends PresentValue<I, K>
      ? never
      : PresentValue<I, K> extends string
        ? K
        : never;
}[keyof I] &
  string;

export type RequirementsByInputValue<I, K extends SelectableInputField<I>> = {
  readonly byValue: { readonly [V in PresentValue<I, K> & string]: WorkspaceChoicePermission };
} & (undefined extends I[K]
  ? { readonly whenAbsent: WorkspaceChoicePermission }
  : { readonly whenAbsent?: never });

function inputDefault(schema: z.ZodObject, input: string): unknown {
  const field = schema.shape[input];
  const parsed = field?.safeParse(undefined);
  return parsed?.success === true ? parsed.data : undefined;
}

function requirementCases(
  input: string,
  byValue: Readonly<Record<string, WorkspaceChoicePermission>>,
  whenAbsent: WorkspaceChoicePermission | undefined,
  defaultValue: unknown,
): string {
  const labels = new Map<WorkspaceChoicePermission, string[]>();
  const label = (choice: WorkspaceChoicePermission, name: string) =>
    labels.set(choice, [...(labels.get(choice) ?? []), name]);
  const leftOut = `\`${input}\` omitted`;
  if (whenAbsent !== undefined) label(whenAbsent, leftOut);
  for (const [value, choice] of Object.entries(byValue))
    label(choice, value === defaultValue ? `\`${value}\` or ${leftOut}` : `\`${value}\``);
  const cases = [...labels].map(([choice, names]) => `- **${names.join(' or ')}** ${choice.text}`);
  return `Permissions depend on \`${input}\`.\n\n${cases.join('\n')}`;
}

export function workspaceRequirementByInput<
  const Schema extends z.ZodObject,
  const Field extends SelectableInputField<z.output<Schema>>,
>(
  schema: Schema,
  input: Field,
  cases: RequirementsByInputValue<z.output<Schema>, Field>,
  text: string,
  options: { readonly brainSharerAdmittedBecause?: string } = {},
) {
  const byValue: Readonly<Record<string, WorkspaceChoicePermission>> = cases.byValue;
  const whenAbsent: WorkspaceChoicePermission | undefined = cases.whenAbsent;
  const because = options.brainSharerAdmittedBecause;
  const brainSharer: BrainSharerAdmission | undefined =
    because === undefined
      ? undefined
      : {
          admitted: true,
          input: 'brainId',
          brain: { object: 'brain', relation: 'can_share' },
          because,
        };
  return {
    requires: {
      kind: 'action-by-input',
      resource: 'workspace',
      input,
      byValue: Object.fromEntries(
        Object.entries(byValue).map(([value, choice]) => [value, choice.requires]),
      ),
      ...(whenAbsent === undefined ? {} : { whenAbsent: whenAbsent.requires }),
      ...(brainSharer === undefined ? {} : { brainSharer }),
    },
    text: `${requirementCases(input, byValue, whenAbsent, inputDefault(schema, input))}${
      because === undefined
        ? ''
        : `\n\nWith \`brainId\`, holding \`can_share\` on that brain also admits you: ${because}`
    }\n\n${text}`,
  } as const satisfies PublicApiPermission;
}

type WorkspaceInvitationPermission = {
  readonly requires: Extract<
    PublicApiPermissionRequirement,
    { kind: 'action' | 'action-by-input' }
  >;
  readonly text: string;
};

export function invitationKinds(
  workspace: WorkspaceInvitationPermission,
  document: { readonly requires: FileInvitationMutation; readonly text: string },
  text: string,
) {
  return {
    requires: {
      kind: 'invitation-kinds',
      workspace: workspace.requires,
      document: document.requires,
    },
    text: `**Workspace invitations**\n\n${workspace.text}\n\n**Document invitations**\n\n${document.text}\n\n**Both types**\n\n${text}`,
  } as const satisfies PublicApiPermission;
}

export const fileInvitationMutation = {
  workspace: { object: 'workspace', relation: 'can_discover' },
  document: { object: 'document', relation: 'can_share' },
} as const satisfies FileInvitationMutation;

export interface DeclaredWorkspaceAction<
  Action extends WorkspaceCapabilityAction = WorkspaceCapabilityAction,
> {
  readonly action: Action;
  readonly replayAdmitted: boolean;
  readonly senderAdmitted: boolean;
}

const MEMBER_LISTS = {
  workspace: 'workspaces_members_list',
  brain: 'brains_members_list',
} as const satisfies Record<MemberResource, string>;

const MEMBER_ACTION_SUBJECTS = {
  changeRole: 'the role change',
  remove: 'the removal',
} as const satisfies Record<MemberCapabilityAction, string>;

type WorkspaceMemberRefusalReason = Exclude<
  KnownWorkspaceMemberCapabilityReason,
  typeof MEMBERSHIP_PENDING
>;

export const WORKSPACE_MEMBER_ACTION_REFUSALS = {
  changeRole: ['insufficient_role', 'member_removed', 'last_owner'],
  remove: ['insufficient_role', 'self'],
} as const satisfies {
  readonly [A in MemberCapabilityAction]: readonly WorkspaceMemberRefusalReason[];
};

export const BRAIN_MEMBER_ACTION_REFUSALS = {
  changeRole: ['insufficient_role', 'last_owner'],
  remove: ['insufficient_role', 'last_owner'],
} as const satisfies {
  readonly [A in MemberCapabilityAction]: readonly KnownBrainMemberRefusalReason[];
};

function memberRefusalStatusText<Reason extends string>(
  reasons: readonly Reason[],
  statuses: Readonly<Record<Reason, number>>,
): string {
  return reasons
    .map((reason) => `\`${statuses[reason]}\` (\`${reason.toUpperCase()}\`)`)
    .join('\n- ');
}

const OWN_ROLE_CHANGE =
  ' Choose a role from `assignableRoles`. Reassigning the current role has no effect.';

function memberActionHead(resource: MemberResource, action: MemberCapabilityAction): string {
  return `Check \`${action}\` in the member’s \`capabilities\` from \`${MEMBER_LISTS[resource]}\`.${action === 'changeRole' ? OWN_ROLE_CHANGE : ''} If ${MEMBER_ACTION_SUBJECTS[action]} fails, \`data.reasons\` lists the corresponding capability reasons.`;
}

export interface WorkspaceMemberActionOptions {
  readonly replayAdmittedBecause?: string;
}

export function workspaceMemberAction<const Action extends MemberCapabilityAction>(
  action: Action,
  text: string,
  options: WorkspaceMemberActionOptions = {},
) {
  const replay =
    options.replayAdmittedBecause === undefined
      ? ''
      : ` Even if the member’s \`capabilities\` list \`member_removed\`, ${options.replayAdmittedBecause}`;
  return {
    requires: {
      kind: 'member-action',
      resource: 'workspace',
      action,
      target: 'userId',
      authority: {
        workspace: { object: 'workspace', relation: 'can_manage_members' },
        additionallyWhenOwnerInvolved: { object: 'workspace', relation: 'can_remove_owners' },
      },
      ...(options.replayAdmittedBecause === undefined
        ? {}
        : { replay: { admitted: true, because: options.replayAdmittedBecause } }),
    },
    text: `Requires \`can_manage_members\` (Owners and Admins). Changes involving an Owner also require \`can_remove_owners\` (Owners only). ${text}${replay}\n\n${memberActionHead('workspace', action)}\n\n- ${memberRefusalStatusText(WORKSPACE_MEMBER_ACTION_REFUSALS[action], WORKSPACE_MEMBER_REFUSAL_STATUSES)}\n- \`404\` if no membership record exists.`,
  } as const satisfies PublicApiPermission;
}

export function brainMemberAction<const Action extends MemberCapabilityAction>(
  action: Action,
  text: string,
) {
  return {
    requires: {
      kind: 'member-action',
      resource: 'brain',
      action,
      target: 'userId',
      authority: {
        workspace: { object: 'workspace', relation: 'can_discover' },
        brain: { object: 'brain', relation: 'can_share' },
        additionallyWhenOwnerInvolved: { object: 'brain', relation: 'can_manage_owners' },
      },
    },
    text: `Requires \`can_discover\` on the workspace and \`can_share\` on the brain (Owners and Editors). Changes involving an Owner also require \`can_manage_owners\` (Owners only). ${text}\n\n${memberActionHead('brain', action)} A \`403\` response identifies the missing permission in \`data.permission\`.\n\n- ${memberRefusalStatusText(BRAIN_MEMBER_ACTION_REFUSALS[action], BRAIN_MEMBER_REFUSAL_STATUSES)}\n- \`404\` if you lack \`can_view\`.`,
  } as const satisfies PublicApiPermission;
}

export interface DeclaredMemberAction<
  Resource extends MemberResource = MemberResource,
  Action extends MemberCapabilityAction = MemberCapabilityAction,
> {
  readonly resource: Resource;
  readonly action: Action;
  readonly replayAdmitted: boolean;
}

export function declaredMemberAction<
  const Resource extends MemberResource,
  const Action extends MemberCapabilityAction,
>(
  permission: PublicApiPermission | undefined,
  resource: Resource,
  action: Action,
): DeclaredMemberAction<Resource, Action> {
  const requires = permission?.requires;
  if (
    requires?.kind !== 'member-action' ||
    requires.resource !== resource ||
    requires.action !== action
  )
    throw new Error(`The operation does not declare the ${resource} member action ${action}`);
  return { resource, action, replayAdmitted: requires.replay?.admitted === true };
}

const STORAGE_LIMIT_SUBJECTS = {
  documentStorage: 'documents',
  assetStorage: 'assets',
} as const satisfies Record<EntitlementLimitName, string>;

function storageLimitText(action: BrainCapabilityAction): string {
  return brainActionLimits(action)
    .map((limit) => `its plan storage limit for ${STORAGE_LIMIT_SUBJECTS[limit]}`)
    .join(' or ');
}

function storageLimitSubjects(action: BrainCapabilityAction): string {
  return brainActionLimits(action)
    .map((limit) => STORAGE_LIMIT_SUBJECTS[limit])
    .join(' or ');
}

function readOnlyRefusalText(kept: boolean): string {
  return kept ? '' : ' The workspace must allow writes.';
}

const STORAGE_REFUSAL_DATA = `\`507\` (\`${STORAGE_LIMIT_REACHED.toUpperCase()}\`)`;

function brainActionHead(actions: BrainActionChoice, relation: BrainActionPermission): string {
  return `Requires \`${relation}\` on the brain and \`can_discover\` on its workspace (${actions.length === 1 ? 'capability' : 'capabilities'} ${listed(actions)}).`;
}

export function brainAction<const Action extends BrainCapabilityAction>(
  entry: { readonly name: Action },
  text: string,
) {
  const { name: action } = entry;
  const relation = brainActionPermission(action);
  const limit = storageLimitText(action);
  const storage =
    limit === '' ? '' : ` Returns ${STORAGE_REFUSAL_DATA} if the workspace exceeds ${limit}.`;
  return {
    requires: {
      kind: 'action',
      resource: 'brain',
      storageLimit: 'guard',
      action,
      workspace: { object: 'workspace', relation: 'can_discover' },
      permission: { object: 'brain', relation },
    },
    text: `${brainActionHead([action], relation)}${readOnlyRefusalText(brainActionKeptWhileWorkspaceReadOnly(action))}${storage} ${text}`,
  } as const satisfies PublicApiPermission;
}

export interface BrainActionsLimitedByWriteOptions {
  readonly replayAdmittedBecause?: string;
}

function writeStorageText(anyOf: BrainActionChoice): string {
  const limited = anyOf.filter((action) => storageLimitText(action) !== '');
  if (limited.length === 0) return '';
  const subjects = limited.map(storageLimitSubjects).join(' or ');
  return `\n\nIf the workspace is over its storage limit for ${subjects}, adding more of that type returns ${STORAGE_REFUSAL_DATA}.`;
}

function replayText(because: string | undefined): string {
  return because === undefined
    ? ''
    : ` Retries can succeed above the storage limit if you still have write access. The server treats a request as a retry when ${because}`;
}

type ActionsOf<Entries extends readonly { readonly name: BrainCapabilityAction }[]> = {
  readonly [Index in keyof Entries]: Entries[Index]['name'];
};

export function brainActionsLimitedByWrite<
  const Entries extends readonly [
    { readonly name: BrainCapabilityAction },
    ...{ readonly name: BrainCapabilityAction }[],
  ],
>(entries: Entries, text: string, options: BrainActionsLimitedByWriteOptions = {}) {
  const anyOf = entries.map(({ name }) => name) as unknown as ActionsOf<Entries> &
    BrainActionChoice;
  assertOneBrainActionGate(anyOf);
  const [leading] = anyOf;
  const relation = brainActionPermission(leading);
  const storage = writeStorageText(anyOf);
  return {
    requires: {
      kind: 'action',
      resource: 'brain',
      storageLimit: 'write',
      anyOf,
      workspace: { object: 'workspace', relation: 'can_discover' },
      permission: { object: 'brain', relation },
      ...(options.replayAdmittedBecause === undefined
        ? {}
        : { replay: { admitted: true, because: options.replayAdmittedBecause } }),
    },
    text: `${brainActionHead(anyOf, relation)}${readOnlyRefusalText(brainActionKeptWhileWorkspaceReadOnly(leading))} ${text}${storage}${replayText(options.replayAdmittedBecause)}`,
  } as const satisfies PublicApiPermission;
}

type AuthorOnlyOption = { readonly authorOnly: CommentAuthorship };

export type FileActionOptions<Action extends DocumentCapabilityAction = DocumentCapabilityAction> =
  { readonly shareOnlyAnswer?: ShareOnlyAnswer } & (
    | { readonly authorOnly?: never }
    | (Action extends 'comment' ? AuthorOnlyOption : never)
  );

const AUTHORED_BY = {
  thread: 'the thread owner',
  message: "the message's author",
} as const satisfies Record<CommentAuthorship, string>;

const SHARE_ONLY_ANSWERS = {
  'operation-check': '',
  'file-capabilities': ` Access through a document share alone returns \`403\` (\`${DOCUMENT_SHARE_ONLY.toUpperCase()}\`). Documents outside the share return \`404\`.`,
} as const;

type ShareOnlyAnswer = keyof typeof SHARE_ONLY_ANSWERS;

const AUTHOR_ONLY_REQUIREMENT = {
  agentActsForPerson: true,
  refusal: { status: 403, code: 'NOT_AUTHOR' },
} as const satisfies CommentAuthorRequirement;

function authorOnlyText(authorship: CommentAuthorship): string {
  return ` Only ${AUTHORED_BY[authorship]} or their agent can perform this action. Otherwise, the API returns \`403\` \`NOT_AUTHOR\`. The file’s \`capabilities\` do not include this check.`;
}

export function fileAction<const Action extends DocumentCapabilityAction>(
  action: Action,
  text: string,
  options: FileActionOptions<NoInfer<Action>> = {},
) {
  const relation = documentActionPermission(action);
  const author = options.authorOnly === undefined ? '' : authorOnlyText(options.authorOnly);
  return {
    requires: {
      kind: 'action',
      resource: 'document',
      action,
      permission: { object: 'document', relation },
      ...(options.authorOnly === undefined ? {} : { authorOnly: AUTHOR_ONLY_REQUIREMENT }),
    },
    text: `Requires \`${relation}\` on the document (capability \`${action}\`) through a brain role. A document share alone is insufficient.${readOnlyRefusalText(false)}${SHARE_ONLY_ANSWERS[options.shareOnlyAnswer ?? 'operation-check']}${author} ${text}`,
  } as const satisfies PublicApiPermission;
}

export type DeclaredBrainAction =
  | ({ readonly resource: 'brain' } & BrainActionStorageCheck)
  | { readonly resource: 'document'; readonly action: DocumentCapabilityAction };

function brainStorageCheck({
  kind: _kind,
  workspace: _workspace,
  permission: _permission,
  replay: _replay,
  ...declared
}: BrainActionRequirement): Extract<DeclaredBrainAction, { resource: 'brain' }> {
  return declared;
}

export function declaredBrainActionPermission(
  declared: DeclaredBrainAction,
): BrainActionPermission {
  switch (declared.resource) {
    case 'document':
      return documentActionBrainPermission(declared.action);
    case 'brain':
      return brainActionPermission(
        declared.storageLimit === 'guard' ? declared.action : declared.anyOf[0],
      );
  }
}

export type BrainActionDeclaration = PublicApiPermission | DeclaredBrainAction;

export function declaredBrainPermission(
  declaration: BrainActionDeclaration | undefined,
): BrainActionPermission | undefined {
  if (declaration === undefined) return undefined;
  if ('resource' in declaration) return declaredBrainActionPermission(declaration);
  const { requires } = declaration;
  if (requires === undefined) return undefined;
  switch (requires.kind) {
    case 'action': {
      const declared = declaredBrainAction(declaration);
      return declared === undefined ? undefined : declaredBrainActionPermission(declared);
    }
    case 'brain-relation':
      return requires.brain.relation;
    case 'document-relation':
      return requires.document.relation;
    case 'document-comment-list':
      return requires.targetedDocument.relation;
    case 'embedded-media-read':
      return requires.brainMember.brain.relation;
    case 'upload-uploader':
    case 'brain-import-creator':
      return requires.membership.kind === 'brain-relation'
        ? requires.membership.brain.relation
        : 'can_view';
    case 'brain-membership':
    case 'brain-reader':
      return 'can_view';
    case 'authenticated-account':
    case 'workspace-relation':
    case 'action-by-input':
    case 'invitation-kinds':
    case 'brain-transfer':
    case 'workspace-brain-list':
    case 'invitation-recipient':
    case 'invitation-acceptance':
    case 'company-email-domain':
    case 'member-action':
    case 'workspace-departure':
    case 'document-access-removal':
    case 'local-server':
    case 'local-endpoint':
      return undefined;
    default: {
      const unhandled: never = requires;
      throw new Error(`No brain lease is decided for the requirement ${String(unhandled)}`);
    }
  }
}

export function declaredBrainAction(
  permission: PublicApiPermission | undefined,
): DeclaredBrainAction | undefined {
  const requires = permission?.requires;
  if (requires?.kind !== 'action') return undefined;
  switch (requires.resource) {
    case 'workspace':
      return undefined;
    case 'brain':
      return brainStorageCheck(requires);
    case 'document':
      return { resource: 'document', action: requires.action };
    default: {
      const unhandled: never = requires;
      throw new Error(`No brain action guard for the action resource in ${String(unhandled)}`);
    }
  }
}

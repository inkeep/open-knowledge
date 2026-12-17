import {
  type BrainActionOperation,
  type BrainCapabilityAction,
  type Capabilities,
  type CloudBrain,
  can,
  operationAction,
  type PublicApiOutputs,
  readBrainCapabilities,
  readWorkspaceCapabilities,
  type WorkspaceCapabilityAction,
} from '@inkeep/openknowledge-core/public-api';
import type { QueryKey } from '@tanstack/react-query';
import {
  type SettingsLayerScope,
  type SettingsScope,
  settingsKeys,
  workspaceReads,
} from '@/lib/data/settings-keys';
import type {
  SettingsLayerOperation,
  SettingsWriteLayer,
  SettingsWriteOperation,
} from '@/lib/data/settings-write';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];
type BrainEntry = CloudBrain;

type WorkspaceDecision = Extract<
  WorkspaceCapabilityAction,
  'update' | 'inviteMembers' | 'manageMembers'
>;
type WorkspaceActionDecision = Extract<
  WorkspaceCapabilityAction,
  'delete' | 'inviteMembers' | 'manageMembers' | 'update' | 'manageCompanyDomains'
>;
type BrainDecision = Extract<
  BrainCapabilityAction,
  'rename' | 'edit' | 'delete' | 'share' | 'manageOwners'
>;

interface LayerDecisions {
  readonly account: Record<string, never>;
  readonly workspace: { readonly decision: WorkspaceDecision };
  readonly project: { readonly decision: BrainDecision };
}

const SETTINGS_WRITE_DECISIONS = {
  'me.settings.update': {},
  'me.update': {},
  'workspaces.update': { decision: 'update' },
  'workspaces.members.update': { decision: 'manageMembers' },
  'brains.update': { decision: 'rename' },
} as const satisfies {
  readonly [O in SettingsWriteOperation]: LayerDecisions[SettingsWriteLayer<O>];
};

const WORKSPACE_ACTION_DECISIONS = {
  'workspaces.delete': { decision: 'delete' },
  'workspaces.invitations.create': { decision: 'inviteMembers' },
  'workspaces.invitations.resend': { decision: 'manageMembers' },
  'workspaces.invitations.delete': { decision: 'manageMembers' },
  'workspaces.members.remove': { decision: 'manageMembers' },
  'workspaces.companyDomains.approve': { decision: 'manageCompanyDomains' },
  'workspaces.companyDomains.remove': { decision: 'manageCompanyDomains' },
} as const satisfies Readonly<Record<string, { readonly decision: WorkspaceActionDecision }>>;

export type WorkspaceAction = keyof typeof WORKSPACE_ACTION_DECISIONS;

const BRAIN_ACTION_DECISIONS = {
  'brains.delete': { decision: 'delete' },
  'brains.transfer': { decision: 'delete' },
  'brains.site.pages.unpublish': { decision: 'delete' },
  'brains.audience.switch': { decision: 'manageOwners' },
  'brains.members.add': { decision: 'share', ownerDecision: 'manageOwners' },
  'brains.leave': { decision: null },
  'brains.documents.access.remove': { decision: 'share' },
} as const satisfies Readonly<Record<string, BrainActionDecision>> & {
  readonly [Operation in BrainActionOperation]?: never;
};

interface BrainActionDecision {
  readonly decision: BrainDecision | null;
  readonly ownerDecision?: BrainDecision;
}

type HandDecidedAction = keyof typeof BRAIN_ACTION_DECISIONS;

type BrainDecidedAction = HandDecidedAction | BrainActionOperation;

export type BrainAction = BrainDecidedAction | 'brains.members.update' | 'brains.members.remove';

type BrainMemberWrite = {
  [A in HandDecidedAction]: (typeof BRAIN_ACTION_DECISIONS)[A] extends {
    readonly ownerDecision: BrainDecision;
  }
    ? A
    : never;
}[HandDecidedAction];

interface BrainMemberChangeTarget {
  readonly owner: boolean;
}

type BrainActionTarget<A extends BrainDecidedAction> = A extends BrainMemberWrite
  ? [target: BrainMemberChangeTarget]
  : [];

type DecisionReadScope = SettingsLayerScope<'workspace' | 'project'>;

function decisionReads(scope: DecisionReadScope): readonly QueryKey[] {
  return scope.layer === 'workspace'
    ? workspaceReads(scope.accountId)
    : [settingsKeys(scope.accountId).brain(scope.brainId)];
}

export function settingsAccessReads(scope: SettingsScope): readonly QueryKey[] {
  return scope.layer === 'account' ? [] : decisionReads(scope);
}

type SettingsAccess<TLayer extends SettingsScope['layer']> =
  | { readonly status: 'pending' }
  | {
      readonly status: 'known';
      readonly allows: (write: { readonly operation: SettingsLayerOperation<TLayer> }) => boolean;
    };

export type WorkspaceAccessDecisions = Pick<WorkspaceEntry, 'capabilities'>;

export type BrainAccessDecisions = Pick<BrainEntry, 'capabilities'>;

export type WorkspaceSettingsAccess = Extract<
  SettingsAccess<'workspace'>,
  { readonly status: 'known' }
> & {
  readonly allowsAction: (action: WorkspaceAction) => boolean;
};

export function workspaceSettingsAccess(entry: WorkspaceAccessDecisions): WorkspaceSettingsAccess {
  const capabilities = readWorkspaceCapabilities(entry.capabilities);
  return {
    status: 'known',
    allows: (write) => can(capabilities, SETTINGS_WRITE_DECISIONS[write.operation].decision),
    allowsAction: (action) => can(capabilities, WORKSPACE_ACTION_DECISIONS[action].decision),
  };
}

export function isBrainTransferTarget(
  workspace: WorkspaceEntry,
  sourceWorkspaceId: string,
): boolean {
  return (
    workspace.id !== sourceWorkspaceId &&
    can(readWorkspaceCapabilities(workspace.capabilities), 'createBrains')
  );
}

export type BrainSettingsAccess =
  | Exclude<SettingsAccess<'project'>, { readonly status: 'known' }>
  | (Extract<SettingsAccess<'project'>, { readonly status: 'known' }> & {
      readonly allowsAction: <A extends BrainDecidedAction>(
        action: A,
        ...target: BrainActionTarget<A>
      ) => boolean;
    });

export function brainSettingsAccess(entry: BrainAccessDecisions | undefined): BrainSettingsAccess {
  if (entry === undefined) return { status: 'pending' };
  const capabilities = readBrainCapabilities(entry.capabilities);
  return {
    status: 'known',
    allows: (write) => can(capabilities, SETTINGS_WRITE_DECISIONS[write.operation].decision),
    allowsAction: (action, ...target) => brainDecisionHolds(capabilities, action, target[0]),
  };
}

export type KnownBrainSettingsAccess = Extract<BrainSettingsAccess, { readonly status: 'known' }>;

export function offersBrainTransfer(access: KnownBrainSettingsAccess): boolean {
  return access.allowsAction('brains.transfer');
}

export function offersBrainTransferTo(
  access: KnownBrainSettingsAccess,
  workspaces: readonly WorkspaceEntry[] | undefined,
  sourceWorkspaceId: string,
): boolean {
  return (
    offersBrainTransfer(access) &&
    (workspaces === undefined ||
      workspaces.some((workspace) => isBrainTransferTarget(workspace, sourceWorkspaceId)))
  );
}

export function offersBrainDeletion(access: KnownBrainSettingsAccess): boolean {
  return access.allowsAction('brains.delete');
}

export function offersBrainInvitations(access: KnownBrainSettingsAccess): boolean {
  return access.allowsAction('brains.members.add', { owner: false });
}

export function offersBrainSharedFiles(access: KnownBrainSettingsAccess): boolean {
  return access.allowsAction('brains.documents.access.remove');
}

export function offersWorkspaceDeletion(access: WorkspaceSettingsAccess): boolean {
  return access.allowsAction('workspaces.delete');
}

export function offersCompanyAccess(entry: Pick<WorkspaceEntry, 'kind' | 'capabilities'>): boolean {
  return (
    entry.kind === 'team' &&
    workspaceSettingsAccess(entry).allowsAction('workspaces.companyDomains.approve')
  );
}

export function managesWorkspaceBilling(entry: Pick<WorkspaceEntry, 'capabilities'>): boolean {
  return can(readWorkspaceCapabilities(entry.capabilities), 'manageBilling');
}

export function allowsStoppingDocumentShares(
  capabilities: BrainAccessDecisions['capabilities'] | undefined,
): boolean {
  const access = brainSettingsAccess(capabilities === undefined ? undefined : { capabilities });
  return access.status === 'known' && offersBrainSharedFiles(access);
}

function isHandDecided(action: BrainDecidedAction): action is HandDecidedAction {
  return Object.hasOwn(BRAIN_ACTION_DECISIONS, action);
}

function brainDecision(
  action: BrainDecidedAction,
  target?: BrainMemberChangeTarget,
): BrainCapabilityAction | null {
  if (!isHandDecided(action)) return operationAction(action);
  const decisions: BrainActionDecision = BRAIN_ACTION_DECISIONS[action];
  return target?.owner === true && decisions.ownerDecision !== undefined
    ? decisions.ownerDecision
    : decisions.decision;
}

function brainDecisionHolds(
  capabilities: Capabilities<BrainCapabilityAction>,
  action: BrainDecidedAction,
  target?: BrainMemberChangeTarget,
): boolean {
  const decision = brainDecision(action, target);
  return decision === null || can(capabilities, decision);
}

export type MembersScreen =
  | { readonly kind: 'personal' }
  | { readonly kind: 'directory' }
  | { readonly kind: 'managed' };

export function deriveMembersScreen(
  entry: Pick<WorkspaceEntry, 'kind' | 'capabilities'>,
): MembersScreen {
  if (entry.kind === 'personal') return { kind: 'personal' };
  return can(readWorkspaceCapabilities(entry.capabilities), 'manageMembers')
    ? { kind: 'managed' }
    : { kind: 'directory' };
}

export type CompanyAccessView<TDomain extends { readonly domain: string }> =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'offer'; readonly offer: string }
  | {
      readonly kind: 'listed';
      readonly approved: readonly TDomain[];
      readonly offer: string | null;
    };

export function deriveCompanyAccessView<TDomain extends { readonly domain: string }>(input: {
  readonly approved: readonly TDomain[];
  readonly companyDomain: string | null;
}): CompanyAccessView<TDomain> {
  const { approved, companyDomain } = input;
  const offer =
    companyDomain !== null && !approved.some((row) => row.domain === companyDomain)
      ? companyDomain
      : null;
  if (approved.length > 0) return { kind: 'listed', approved, offer };
  return offer === null ? { kind: 'hidden' } : { kind: 'offer', offer };
}

import { BRAIN_ROLES } from '../../brain-permissions.ts';
import { BRAIN_PUBLIC_API_FAMILY_SEGMENTS } from '../../brain-route-families.ts';
import {
  type BrainCapabilityAction,
  brainActionLimits,
  brainActionReasons,
  brainPermissionReasons,
  type DocumentCapabilitySource,
  documentPermissionReasons,
  type KnownActionRefusalReason,
  type KnownBrainCapabilityReason,
} from '../../capabilities.ts';
import type { DocumentPermission } from '../../document-permissions.ts';
import { declaredBrainAction, type PublicApiPermission } from '../../permission.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from './brain.ts';
import { causes } from './index.ts';

export const BRAIN_ACCESS_CAUSES = causes(...BRAIN_ACCESS_CAUSE_CODES);

type BrainAccessCauseCode = (typeof BRAIN_ACCESS_CAUSE_CODES)[number];

const LEASE_CAUSE_CODES = [
  'INSUFFICIENT_ROLE',
  'BRAIN_ACTION_SUPERSEDED',
  'BRAIN_ACTION_STALE',
] as const satisfies readonly BrainAccessCauseCode[];

const DOCUMENT_LEASE_CAUSE_CODES = [
  'BRAIN_ACTION_SUPERSEDED',
  'BRAIN_ACTION_STALE',
] as const satisfies readonly BrainAccessCauseCode[];

type AccessCauses<Code extends BrainAccessCauseCode> = Pick<typeof BRAIN_ACCESS_CAUSES, Code>;

type LeaseCauses = AccessCauses<(typeof LEASE_CAUSE_CODES)[number]>;

type DocumentLeaseCauses = AccessCauses<(typeof DOCUMENT_LEASE_CAUSE_CODES)[number]>;

type ViewsBrain = {
  readonly requires: {
    readonly kind: 'brain-relation';
    readonly brain: { readonly relation: 'can_view' };
  };
};

type KeptWhileReadOnly = {
  readonly requires: {
    readonly kind: 'brain-relation';
    readonly brain: { readonly relation: 'can_delete' | 'can_manage_owners' | 'can_rename' };
  };
};

type ReadOnlyCauses<Permission> = Permission extends KeptWhileReadOnly
  ? Record<never, never>
  : Partial<AccessCauses<'WORKSPACE_READ_ONLY'>>;

type ActionsOf<Requires> = Requires extends { readonly anyOf: readonly (infer Action)[] }
  ? Action
  : Requires extends { readonly action: infer Action }
    ? Action
    : never;

type StorageCauses<Permission> = Permission extends { readonly requires: infer Requires }
  ? [Extract<ActionsOf<Requires>, 'createDocuments' | 'upload'>] extends [never]
    ? Record<never, never>
    : Partial<AccessCauses<'STORAGE_LIMIT_REACHED'>>
  : Record<never, never>;

export type BrainAccessCauses<Permission> = Permission extends ViewsBrain
  ? LeaseCauses
  : LeaseCauses & ReadOnlyCauses<Permission> & StorageCauses<Permission>;

export type ControlPlaneBrainCauses<Permission, Effect> = Permission extends ViewsBrain
  ? Record<never, never>
  : AccessCauses<'INSUFFICIENT_ROLE'> &
      (Effect extends 'read' ? Record<never, never> : ReadOnlyCauses<Permission>);

type BrainServerSegment =
  (typeof BRAIN_PUBLIC_API_FAMILY_SEGMENTS)[keyof typeof BRAIN_PUBLIC_API_FAMILY_SEGMENTS];

export type BrainServerPath =
  | `/v1/brains/{brainId}/${BrainServerSegment}`
  | `/v1/brains/{brainId}/${BrainServerSegment}/${string}`;

const BRAIN_SERVER_SEGMENTS: ReadonlySet<string> = new Set(
  Object.values(BRAIN_PUBLIC_API_FAMILY_SEGMENTS),
);

export function isBrainServerPath(path: string): path is BrainServerPath {
  const [, version, brains, brainId, segment] = path.split('/');
  return (
    version === 'v1' &&
    brains === 'brains' &&
    brainId === '{brainId}' &&
    segment !== undefined &&
    BRAIN_SERVER_SEGMENTS.has(segment)
  );
}

type DocumentAccessCauses<Permission> = Permission extends {
  readonly requires: {
    readonly kind: 'document-relation';
    readonly document: { readonly relation: 'can_view' };
  };
}
  ? DocumentLeaseCauses
  : DocumentLeaseCauses &
      Partial<AccessCauses<'INSUFFICIENT_ROLE' | 'DOCUMENT_SHARE_ONLY' | 'WORKSPACE_READ_ONLY'>>;

const UNDER_EVERY_RULE = { kind: 'state_only', workspaceReadOnly: true } as const;

const EVERY_DOCUMENT_ACCESS_SOURCE: readonly DocumentCapabilitySource[] = [
  ...BRAIN_ROLES.map((role) => ({ kind: 'brain_role', role }) as const),
  { kind: 'file_share' },
];

function causeOf(reason: KnownActionRefusalReason): BrainAccessCauseCode {
  const code = BRAIN_ACCESS_CAUSE_CODES.find((candidate) => candidate === reason.toUpperCase());
  if (code === undefined) throw new Error(`No brain access cause answers the reason ${reason}`);
  return code;
}

function limitedActions(actions: readonly BrainCapabilityAction[]): KnownBrainCapabilityReason[] {
  return actions.some((action) => brainActionLimits(action).length > 0)
    ? ['storage_limit_reached']
    : [];
}

function ruleReasons(permission: PublicApiPermission): readonly KnownBrainCapabilityReason[] {
  const declared = declaredBrainAction(permission);
  if (declared?.resource === 'brain') {
    const actions = declared.storageLimit === 'guard' ? [declared.action] : declared.anyOf;
    return [...brainActionReasons(UNDER_EVERY_RULE, actions), ...limitedActions(actions)];
  }
  const requires = permission.requires;
  if (requires?.kind === 'brain-relation')
    return brainPermissionReasons(UNDER_EVERY_RULE, requires.brain.relation);
  throw new Error('Brain access causes follow only from a brain action or a brain relation');
}

export function brainAccessCauses<const Permission extends PublicApiPermission>(
  permission: Permission,
): BrainAccessCauses<Permission> {
  const derived: Partial<typeof BRAIN_ACCESS_CAUSES> = causes(
    ...LEASE_CAUSE_CODES,
    ...ruleReasons(permission).map(causeOf),
  );
  return derived as BrainAccessCauses<Permission>;
}

export function controlPlaneBrainCauses<
  const Permission extends PublicApiPermission,
  const Effect extends string,
>(permission: Permission, effect: Effect): ControlPlaneBrainCauses<Permission, Effect> {
  const requires = permission.requires;
  const views = requires?.kind === 'brain-relation' && requires.brain.relation === 'can_view';
  const derived: Partial<typeof BRAIN_ACCESS_CAUSES> = causes(
    ...(views ? [] : (['INSUFFICIENT_ROLE'] as const)),
    ...(effect === 'read' ? [] : ruleReasons(permission).map(causeOf)),
  );
  return derived as ControlPlaneBrainCauses<Permission, Effect>;
}

function documentRelation(permission: PublicApiPermission): DocumentPermission {
  const requires = permission.requires;
  if (requires?.kind === 'action' && requires.resource === 'document')
    return requires.permission.relation;
  if (requires?.kind === 'document-relation') return requires.document.relation;
  if (requires?.kind === 'document-comment-list') return requires.targetedDocument.relation;
  throw new Error('Document access causes follow only from a document relation');
}

export function documentAccessCauses<const Permission extends PublicApiPermission>(
  permission: Permission,
): DocumentAccessCauses<Permission> {
  const relation = documentRelation(permission);
  return causes(
    ...DOCUMENT_LEASE_CAUSE_CODES,
    ...EVERY_DOCUMENT_ACCESS_SOURCE.flatMap((source) =>
      documentPermissionReasons({ ...source, workspaceReadOnly: true }, relation),
    ).map(causeOf),
  ) as DocumentAccessCauses<Permission>;
}

import { BRAIN_ROLES } from '../../brain-permissions.ts';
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

export type BrainAccessCauses<Permission> = Permission extends {
  readonly requires: {
    readonly kind: 'brain-relation';
    readonly brain: { readonly relation: infer Relation };
  };
}
  ? [Relation] extends ['can_view']
    ? LeaseCauses
    : LeaseCauses & Partial<AccessCauses<'WORKSPACE_READ_ONLY'>>
  : Partial<typeof BRAIN_ACCESS_CAUSES>;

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
  return causes(
    ...LEASE_CAUSE_CODES,
    ...ruleReasons(permission).map(causeOf),
  ) as BrainAccessCauses<Permission>;
}

function documentRelation(permission: PublicApiPermission): DocumentPermission {
  const requires = permission.requires;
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

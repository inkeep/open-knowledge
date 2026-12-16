import {
  type BrainCapabilityAction,
  brainActionLimits,
  brainActionReasons,
  brainPermissionReasons,
  type KnownBrainCapabilityReason,
} from '../../capabilities.ts';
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

const UNDER_EVERY_RULE = { kind: 'state_only', workspaceReadOnly: true } as const;

function causeOf(reason: KnownBrainCapabilityReason): BrainAccessCauseCode {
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

export function brainAccessCauses(
  permission: PublicApiPermission,
): Partial<typeof BRAIN_ACCESS_CAUSES> {
  return causes(...LEASE_CAUSE_CODES, ...ruleReasons(permission).map(causeOf));
}

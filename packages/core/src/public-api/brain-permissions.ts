import * as z from 'zod';
import {
  AUTHZ_PERMISSION_ROLES,
  AUTHZ_PERMISSIONS,
  type AuthzPermissionAction,
  type AuthzPermissionRelation,
} from './authz-permissions.generated.ts';
import { BRAIN_ACTION_REGISTRY } from './brain/actions.ts';
import type { KnownReason } from './reasons.ts';
import { responseEnum } from './response-enum.ts';

export const BRAIN_AUDIENCES = ['team', 'restricted'] as const;

export const BrainAudienceSchema = z.enum(BRAIN_AUDIENCES).meta({
  description:
    '`team` gives active workspace members Editor access, assigned Viewers included, and Owners keep their role; `restricted` uses assigned roles. Guests inherit nothing. New brains default to `team` in Team workspaces and `restricted` in Personal ones.',
});
export type BrainAudience = z.infer<typeof BrainAudienceSchema>;

export function knownBrainAudience(audience: string): BrainAudience | undefined {
  return BRAIN_AUDIENCES.find((known) => known === audience);
}

export const BrainRevisionSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,15})$/)
  .meta({
    description: 'Internal access snapshot number.',
  });

export const BRAIN_ROLES = ['owner', 'editor', 'viewer'] as const;

export const BrainRoleSchema = z
  .enum(BRAIN_ROLES)
  .meta({ description: 'Direct brain role for an active workspace member.' });

export type BrainRole = z.infer<typeof BrainRoleSchema>;

export function knownBrainRole(role: string): BrainRole | undefined {
  return BRAIN_ROLES.find((known) => known === role);
}

export const BRAIN_PERMISSION_ALIASES = {
  createDocuments: 'edit',
  upload: 'edit',
  import: 'edit',
  manageExistingAccess: 'share',
} as const satisfies {
  readonly [Alias in AuthzPermissionAction<'brain'>]?: AuthzPermissionAction<'brain'>;
};

type BrainPermissionAlias = keyof typeof BRAIN_PERMISSION_ALIASES;

export type BrainPermissionAction = Exclude<AuthzPermissionAction<'brain'>, BrainPermissionAlias>;
export type BrainActionPermission = (typeof AUTHZ_PERMISSIONS)['brain'][BrainPermissionAction];

export const BRAIN_PERMISSION_ACTIONS = (
  Object.keys(AUTHZ_PERMISSIONS.brain) as AuthzPermissionAction<'brain'>[]
).filter(
  (action): action is BrainPermissionAction => !Object.hasOwn(BRAIN_PERMISSION_ALIASES, action),
);

export function checkedBrainPermissionAction(
  action: AuthzPermissionAction<'brain'>,
): BrainPermissionAction {
  return Object.hasOwn(BRAIN_PERMISSION_ALIASES, action)
    ? BRAIN_PERMISSION_ALIASES[action as BrainPermissionAlias]
    : (action as BrainPermissionAction);
}

export function checkedBrainPermission(
  permission: AuthzPermissionRelation<'brain'>,
): BrainActionPermission {
  const [action] = Object.entries(AUTHZ_PERMISSIONS.brain).find(
    ([, relation]) => relation === permission,
  ) ?? [permission];
  return AUTHZ_PERMISSIONS.brain[
    checkedBrainPermissionAction(action as AuthzPermissionAction<'brain'>)
  ];
}

const BRAIN_PERMISSION_DESCRIPTIONS = {
  view: 'Read brain content.',
  comment:
    'Read comments and counts, receive notifications and write comments while signed in. Document access and authorship rules still apply.',
  delete: 'Delete the entire brain. Individual files have separate deletion rules.',
} as const satisfies { readonly [A in BrainPermissionAction]?: string };

type DescribedByItsAction = Exclude<
  BrainPermissionAction,
  keyof typeof BRAIN_PERMISSION_DESCRIPTIONS
>;

export function brainPermissionRoles(action: BrainPermissionAction): readonly BrainRole[] {
  return AUTHZ_PERMISSION_ROLES.brain[AUTHZ_PERMISSIONS.brain[action]];
}

export function brainPermissionAccess(action: BrainPermissionAction): string {
  const roles = brainPermissionRoles(action);
  return roles.length === 1 && roles[0] === 'owner'
    ? 'Owner access'
    : `${AUTHZ_PERMISSIONS.brain[action].slice('can_'.length).replaceAll('_', ' ')} access`;
}

export function brainPermissionDescription(action: BrainPermissionAction): string {
  if (Object.hasOwn(BRAIN_PERMISSION_DESCRIPTIONS, action))
    return BRAIN_PERMISSION_DESCRIPTIONS[action as keyof typeof BRAIN_PERMISSION_DESCRIPTIONS];
  const { description } = BRAIN_ACTION_REGISTRY[action as DescribedByItsAction];
  return `${description.charAt(0).toUpperCase()}${description.slice(1)}.`;
}

const BRAIN_ACTIONS_BY_PERMISSION: ReadonlyMap<string, BrainPermissionAction> = new Map(
  BRAIN_PERMISSION_ACTIONS.map((action) => [AUTHZ_PERMISSIONS.brain[action], action]),
);

export function brainPermissionAction(permission: BrainActionPermission): BrainPermissionAction {
  const action = BRAIN_ACTIONS_BY_PERMISSION.get(permission);
  if (action === undefined) throw new Error(`No brain permission is named ${permission}`);
  return action;
}

type CapabilityKey<A extends string> = `can${Capitalize<A>}`;

export type BrainCapabilityKey = CapabilityKey<BrainPermissionAction>;

export type BrainCapabilities = { [K in BrainCapabilityKey]: boolean };

type ByCapabilityKey<T extends { readonly [A in BrainPermissionAction]: unknown }> = {
  readonly [A in BrainPermissionAction as CapabilityKey<A>]: T[A];
};

export function brainCapabilityKey<A extends BrainPermissionAction>(action: A): CapabilityKey<A> {
  return `can${action.charAt(0).toUpperCase()}${action.slice(1)}` as CapabilityKey<A>;
}

function byCapabilityKey<T extends { readonly [A in BrainPermissionAction]: unknown }>(
  of: <A extends BrainPermissionAction>(action: A) => T[A],
): ByCapabilityKey<T> {
  return Object.fromEntries(
    BRAIN_PERMISSION_ACTIONS.map((action) => [brainCapabilityKey(action), of(action)]),
  ) as ByCapabilityKey<T>;
}

export const brainCapabilityPermissions = byCapabilityKey<(typeof AUTHZ_PERMISSIONS)['brain']>(
  (action) => AUTHZ_PERMISSIONS.brain[action],
);

export const BrainPermissionCapabilitiesSchema = z
  .object(
    byCapabilityKey<{ readonly [A in BrainPermissionAction]: z.ZodDefault<z.ZodBoolean> }>(
      (action) =>
        z
          .boolean()
          .default(false)
          .meta({ description: brainPermissionDescription(action) }),
    ),
  )
  .meta({
    description:
      'Permissions for this access revision. Ignore unknown permissions and treat missing ones as denied.',
  });

const BRAIN_PERMISSIONS = BRAIN_PERMISSION_ACTIONS.map(
  (action) => AUTHZ_PERMISSIONS.brain[action],
) as [BrainActionPermission, ...BrainActionPermission[]];

export const BrainPermissionSchema = z.enum(BRAIN_PERMISSIONS);

export const RequiredBrainPermissionSchema = responseEnum(BRAIN_PERMISSIONS).optional().meta({
  description: 'Permission required for this operation.',
});

export function brainCapabilitiesFrom(
  granted: (permission: BrainActionPermission, action: BrainPermissionAction) => boolean,
): BrainCapabilities {
  return byCapabilityKey<{ readonly [A in BrainPermissionAction]: boolean }>((action) =>
    granted(AUTHZ_PERMISSIONS.brain[action], action),
  );
}

export function brainRoleGrants(role: BrainRole, action: BrainPermissionAction): boolean {
  const granted: readonly BrainRole[] = brainPermissionRoles(action);
  return granted.includes(role);
}

export const WORKSPACE_READ_ONLY_REASON = 'workspace_read_only' satisfies KnownReason;

export const BrainAccessLimitSchema = z.string().min(1).meta({
  description:
    'Legacy field for read-only workspaces. The brain applies read-only restrictions independently and ignores this value.',
});

const brainScope = z.literal('project');
const deniedDecision = z.strictObject({ allowed: z.literal(false) });
const membershipDecision = z.strictObject({
  allowed: z.literal(false),
  mode: z.literal('membership').meta({
    description: 'Legacy membership check. Always denies access.',
  }),
  authorizationRevision: BrainRevisionSchema,
});
const roleDecision = z.strictObject({
  allowed: z.literal(true),
  authorizationRevision: BrainRevisionSchema,
  role: BrainRoleSchema.meta({
    description:
      'Effective role. In a Team brain, Owners keep their role and all other active workspace members inherit Editor access, including assigned Viewers. Restricted brains use assigned roles.',
  }),
  accessSource: z.literal('team').optional().meta({
    description:
      '`team` when the role comes from Team access, including assigned Viewers and Editors. Omitted for brain Owners and Restricted brains.',
  }),
  capabilities: BrainPermissionCapabilitiesSchema.extend({
    canView: z.literal(true).meta({ description: brainPermissionDescription('view') }),
  }),
  accessLimit: BrainAccessLimitSchema.optional(),
});

export const BrainAuthorizationDecisionSchema = z.union([
  deniedDecision.extend({ scope: brainScope }),
  membershipDecision.extend({ scope: brainScope }),
  roleDecision.extend({ scope: brainScope }),
]);

export type BrainAuthorizationDecision = z.infer<typeof BrainAuthorizationDecisionSchema>;

export function grantsBrainPermission(
  capabilities: Readonly<BrainCapabilities>,
  permission: BrainActionPermission,
): boolean {
  return capabilities[brainCapabilityKey(brainPermissionAction(permission))];
}

export function isBrainMembershipDecision(
  decision: BrainAuthorizationDecision,
): decision is Extract<BrainAuthorizationDecision, { mode: 'membership' }> {
  return !decision.allowed && 'mode' in decision && decision.mode === 'membership';
}

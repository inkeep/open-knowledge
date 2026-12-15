import {
  AUTHZ_PERMISSIONS,
  type AuthzPermissionAction,
  type AuthzPermissionRelation,
} from '../authz-permissions.generated.ts';
import type { ReasonOf } from '../reasons.ts';
import type { Fact, FactsOf, Hint } from '../rule-facts.ts';
import type { EntitlementLimitName } from '../workspace-entitlement-state.ts';
import type { BRAIN_RULE } from './rules.ts';

export type BrainPermission = AuthzPermissionRelation<'brain'>;

export type BrainPermissionName = AuthzPermissionAction<'brain'>;

export type BrainReason = ReasonOf<'brain'>;

export interface BrainRule<
  Reads extends readonly Fact[] = readonly Fact[],
  Reason extends BrainReason = BrainReason,
> {
  readonly level: 'brain';
  readonly reads: Reads;
  refusesWhen(facts: FactsOf<Reads>): boolean;
  readonly reason: Reason;
  readonly storageLimit?: EntitlementLimitName;
}

export function defineBrainRule<
  const Reads extends readonly Fact[],
  const Reason extends BrainReason,
>(rule: {
  readonly reads: Reads;
  readonly refusesWhen: (facts: FactsOf<Reads>) => boolean;
  readonly reason: Reason;
  readonly storageLimit?: EntitlementLimitName;
}): BrainRule<Reads, Reason> {
  return { ...rule, level: 'brain' };
}

export type BrainBlockingRule = (typeof BRAIN_RULE)[keyof typeof BRAIN_RULE];

export interface BrainActionSpec {
  readonly permission: BrainPermission;
  readonly blockedWhen: readonly BrainBlockingRule[];
  readonly limitedBy: readonly EntitlementLimitName[];
  readonly description: string & Hint<'Completes "whether you can …": lowercase, no final period'>;
}

type BrainPermissions = (typeof AUTHZ_PERMISSIONS)['brain'];

export type BrainPermissionNameOf<Permission extends BrainPermission> = {
  [Name in BrainPermissionName]: BrainPermissions[Name] extends Permission ? Name : never;
}[BrainPermissionName];

export type BrainActionEntry<Spec extends BrainActionSpec = BrainActionSpec> = Spec & {
  readonly name: BrainPermissionNameOf<Spec['permission']>;
};

export type AnyBrainActionEntry = BrainActionSpec & {
  readonly name: BrainPermissionName;
};

function defineBrainAction<const Spec extends BrainActionSpec>(spec: Spec): BrainActionEntry<Spec> {
  const named = Object.entries(AUTHZ_PERMISSIONS.brain).find(
    ([, relation]) => relation === spec.permission,
  );
  if (named === undefined)
    throw new Error(`${spec.permission} is not a brain permission of the OpenFGA model`);
  return { ...spec, name: named[0] as BrainPermissionNameOf<Spec['permission']> };
}

export const brain = { action: defineBrainAction } as const;

type MissingPrimaryActions<
  Unreported,
  Actions extends readonly { readonly name: string }[],
  RefusalOnly extends readonly { readonly name: string }[],
> = Exclude<
  BrainPermissionName,
  keyof Unreported | Actions[number]['name'] | RefusalOnly[number]['name']
>;

export function defineBrainActions<
  const Unreported extends { readonly [Name in BrainPermissionName]?: string },
  const RefusalOnly extends readonly AnyBrainActionEntry[],
  const Actions extends readonly AnyBrainActionEntry[],
>(
  _unreported: Unreported,
  _refusalOnly: RefusalOnly,
  actions: Actions &
    ([MissingPrimaryActions<Unreported, Actions, RefusalOnly>] extends [never]
      ? unknown
      : {
          readonly everyOpenFgaBrainPermissionNeedsAnAction: MissingPrimaryActions<
            Unreported,
            Actions,
            RefusalOnly
          >;
        }),
): { readonly [Entry in Actions[number] as Entry['name']]: Entry } {
  return Object.fromEntries(actions.map((entry) => [entry.name, entry])) as never;
}

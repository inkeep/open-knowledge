import {
  AUTHZ_PERMISSIONS,
  type AuthzPermissionAction,
  type AuthzPermissionRelation,
} from '../authz-permissions.generated.ts';
import type { ReasonOf } from '../reasons.ts';
import type { Fact, FactsOf, Hint } from '../rule-facts.ts';
import type { WorkspaceRefusedMeasureId } from '../usage-measures.ts';
import type { WORKSPACE_RULE } from './rules.ts';

export type WorkspacePermission = AuthzPermissionRelation<'workspace'>;

export type WorkspaceReason = ReasonOf<'workspace'>;

export interface WorkspaceLimitReached {
  readonly limit: WorkspaceRefusedMeasureId;
  readonly maximum: number;
}

export interface WorkspaceRule<
  Reads extends readonly Fact[] = readonly Fact[],
  Reason extends WorkspaceReason = WorkspaceReason,
  ReplacesRoleReason extends boolean = boolean,
> {
  readonly level: 'workspace';
  readonly reads: Reads;
  refusesWhen(facts: FactsOf<Reads>): boolean;
  readonly reason: Reason;
  readonly replacesRoleReason: ReplacesRoleReason;
  readonly keptWhileAccessIsApplied?: true;
  readonly unlessHeld?: WorkspacePermission;
  limitReached?(facts: FactsOf<Reads>): WorkspaceLimitReached | undefined;
}

export function defineRule<
  const Reads extends readonly Fact[],
  const Reason extends WorkspaceReason,
  const ReplacesRoleReason extends boolean,
>(rule: {
  readonly reads: Reads;
  readonly refusesWhen: (facts: FactsOf<Reads>) => boolean;
  readonly reason: Reason;
  readonly replacesRoleReason: ReplacesRoleReason;
  readonly keptWhileAccessIsApplied?: true;
  readonly unlessHeld?: WorkspacePermission;
  readonly limitReached?: (facts: FactsOf<Reads>) => WorkspaceLimitReached | undefined;
}): WorkspaceRule<Reads, Reason, ReplacesRoleReason> {
  return { ...rule, level: 'workspace' };
}

export type WorkspaceBlockingRule = (typeof WORKSPACE_RULE)[keyof typeof WORKSPACE_RULE];

type WorkspacePermissions = (typeof AUTHZ_PERMISSIONS)['workspace'];

export type WorkspaceActionName = AuthzPermissionAction<'workspace'>;

export type ActionOfPermission<Permission extends WorkspacePermission> = {
  [Action in WorkspaceActionName]: WorkspacePermissions[Action] extends Permission ? Action : never;
}[WorkspaceActionName];

export interface WorkspaceActionSpec {
  readonly permission: WorkspacePermission;
  readonly blockedWhen: readonly WorkspaceBlockingRule[];
  readonly limitedBy: readonly WorkspaceRefusedMeasureId[];
  readonly description: string & Hint<'Completes "whether you can …": lowercase, no final period'>;
}

export type WorkspaceAction<Spec extends WorkspaceActionSpec = WorkspaceActionSpec> = Spec & {
  readonly name: ActionOfPermission<Spec['permission']>;
};

function defineWorkspaceAction<const Spec extends WorkspaceActionSpec>(
  spec: Spec,
): WorkspaceAction<Spec> {
  const named = Object.entries(AUTHZ_PERMISSIONS.workspace).find(
    ([, relation]) => relation === spec.permission,
  );
  if (named === undefined)
    throw new Error(`${spec.permission} is not a workspace permission of the OpenFGA model`);
  return { ...spec, name: named[0] as ActionOfPermission<Spec['permission']> };
}

export const workspace = { action: defineWorkspaceAction } as const;

type MissingActions<
  Unreported,
  Actions extends readonly { readonly name: WorkspaceActionName }[],
> = Exclude<WorkspaceActionName, keyof Unreported | Actions[number]['name']>;

export function defineWorkspaceActions<
  const Unreported extends { readonly [Action in WorkspaceActionName]?: string },
  const Actions extends readonly WorkspaceAction[],
>(
  _unreported: Unreported,
  actions: Actions &
    ([MissingActions<Unreported, Actions>] extends [never]
      ? unknown
      : {
          readonly everyOpenFgaWorkspacePermissionNeedsAnAction: MissingActions<
            Unreported,
            Actions
          >;
        }),
): { readonly [Entry in Actions[number] as Entry['name']]: Entry } {
  return Object.fromEntries(actions.map((entry) => [entry.name, entry])) as never;
}

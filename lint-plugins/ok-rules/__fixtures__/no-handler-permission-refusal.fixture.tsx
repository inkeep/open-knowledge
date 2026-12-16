// biome-ignore-all format: fixture cases keep one diagnostic per marked line
// biome-ignore-all lint/correctness/noUnusedVariables: each declaration is a positive or negative case
// FIXTURE — drives `no-handler-permission-refusal.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Positive cases (one per line, each prefixed `p`): a handler module that refuses a caller
// itself, by calling or constructing a permission refusal. Negative cases (prefixed `n`): the
// adjacent shapes the rule must NOT match: the same names imported from a package, compared with
// instanceof or passed along without a call, a credential refusal through the route's own errors,
// a not-found for the route's own resource, and a longer name sharing a prefix.

import {
  createWorkspaceActionGuard,
  createWorkspaceMemberGuard,
  guardWorkspaceAction,
  organizationPermissionDenied,
  requireOrganizationPermission,
  requireWorkspaceRole,
  roleRecheckRefusal,
  UNLISTED_CALLER,
  WorkspaceRoleRefusal,
  workspaceRoleRefusal,
  workspaceRuleRefusal,
} from '@example/refusals'; // n the names imported

declare const errors: { FORBIDDEN(options: { message: string }): Error; NOT_FOUND(options: { message: string }): Error };
declare const may: () => Promise<boolean>;
declare const requireWorkspaceAction: (...args: readonly unknown[]) => Promise<void>;
declare const requireWorkspaceMemberAction: (...args: readonly unknown[]) => Promise<void>;
declare const options: { requireWorkspaceAction(workspaceId: string): Promise<void> };

// === Positive cases — must fire ===

export const pDenied = () => organizationPermissionDenied('can_discover'); // p a membership refusal
export const pRole = () => workspaceRoleRefusal('update', ['insufficient_role']); // p a role refusal
export const pRoleClass = () => new WorkspaceRoleRefusal('Workspace access denied', ['insufficient_role']); // p a role refusal constructed
export const pRule = () => workspaceRuleRefusal(['team_workspace_required']); // p a rule refusal
export const pUnlisted = () => UNLISTED_CALLER.workspace(); // p the retired unlisted-caller table
export const pRequire = () => requireOrganizationPermission(undefined as never, undefined, 'w', 'u', 'can_update'); // p a permission check that refuses
export const pRecheck = () => requireWorkspaceRole(may, { name: 'update' }, () => new Error('gone')); // p a role check that refuses
export const pRecheckRefusal = () => roleRecheckRefusal(may, { name: 'update' }, () => new Error('gone')); // p a recheck refusal
export const pGuard = () => guardWorkspaceAction(undefined as never, 'w', undefined as never, undefined as never); // p the workspace guard called by hand
export const pRequireAction = () => requireWorkspaceAction(undefined as never, 'w', undefined as never, undefined as never); // p the retired handler-side action check
export const pRequireMember = () => requireWorkspaceMemberAction(undefined as never, 'w', undefined as never, undefined as never, () => new Error('gone')); // p the member check called by hand
export const pInjected = () => options.requireWorkspaceAction('w'); // p a check handed in through options
export const pFactory = () => createWorkspaceActionGuard(undefined as never); // p a guard built in the handler module
export const pMemberGuard = () => createWorkspaceMemberGuard(undefined as never); // p a member guard built in the handler module

// === Negative cases — must NOT fire ===

export const nInstance = (cause: unknown) => cause instanceof WorkspaceRoleRefusal; // n an instanceof check maps errors, it refuses no one
export const nPassed = [organizationPermissionDenied, UNLISTED_CALLER]; // n names passed along without a call
export const nCredential = () => errors.FORBIDDEN({ message: 'Open billing from a signed-in browser' }); // n a credential refusal through the route's errors
export const nOwnResource = () => errors.NOT_FOUND({ message: 'Company domain not found' }); // n a not-found for the route's own resource
export const nLookalike = () => workspaceRoleRefusalCount(); // n a longer name sharing a prefix
declare function workspaceRoleRefusalCount(): number;

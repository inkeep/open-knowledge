import { AUTHZ_PERMISSIONS as AUTHZ } from '../authz-permissions.generated.ts';
import { PLAN_LIMIT } from '../plan-limits.ts';
import { defineWorkspaceActions, workspace } from './define.ts';
import { WORKSPACE_RULE } from './rules.ts';

export const inviteMembers = workspace.action({
  permission: AUTHZ.workspace.inviteMembers,
  blockedWhen: [WORKSPACE_RULE.isWorkspacePersonal, WORKSPACE_RULE.isInviterOutsideCompanyDomains],
  limitedBy: [],
  description:
    'invite people to the workspace. Members can only invite people at their own email domain as Members',
});

export const createBrains = workspace.action({
  permission: AUTHZ.workspace.createBrains,
  blockedWhen: [WORKSPACE_RULE.isWorkspaceUnpaid],
  limitedBy: [PLAN_LIMIT.brainCount],
  description: 'create brains in the workspace',
});

export const manageBilling = workspace.action({
  permission: AUTHZ.workspace.manageBilling,
  blockedWhen: [WORKSPACE_RULE.isBillingUnavailable],
  limitedBy: [],
  description: 'add a card to the workspace and change or cancel its subscription',
});

export const updateWorkspace = workspace.action({
  permission: AUTHZ.workspace.update,
  blockedWhen: [],
  limitedBy: [],
  description: 'rename the workspace and change its settings',
});

export const deleteWorkspace = workspace.action({
  permission: AUTHZ.workspace.delete,
  blockedWhen: [],
  limitedBy: [],
  description: 'delete the workspace',
});

export const manageMembers = workspace.action({
  permission: AUTHZ.workspace.manageMembers,
  blockedWhen: [WORKSPACE_RULE.isWorkspacePersonal],
  limitedBy: [],
  description:
    'invite Admins, resend or revoke invitations, and change roles or remove Members and Admins. Only Owners can grant, change or remove an Owner role',
});

export const manageCompanyDomains = workspace.action({
  permission: AUTHZ.workspace.manageCompanyDomains,
  blockedWhen: [WORKSPACE_RULE.isWorkspacePersonal],
  limitedBy: [],
  description: 'manage the company email domains people can use to join the workspace',
});

export const viewAdmin = workspace.action({
  permission: AUTHZ.workspace.viewAdmin,
  blockedWhen: [],
  limitedBy: [],
  description:
    'use `workspaces_members_list` to see former members and available actions for each person',
});

export const UNREPORTED_WORKSPACE_PERMISSIONS = {
  discover: 'Seeing the workspace at all; a reply about it already says so.',
  manageBrains: 'Managing brains you hold no grant on, which brain replies report per brain.',
  removeOwners: 'A second permission some member changes need, which member rows will report.',
} as const;

export const WORKSPACE_ACTION_REGISTRY = defineWorkspaceActions(UNREPORTED_WORKSPACE_PERMISSIONS, [
  inviteMembers,
  createBrains,
  manageBilling,
  updateWorkspace,
  deleteWorkspace,
  manageMembers,
  manageCompanyDomains,
  viewAdmin,
]);

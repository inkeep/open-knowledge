import { AUTHZ_PERMISSIONS as AUTHZ } from '../authz-permissions.generated.ts';
import { PLAN_LIMIT } from '../plan-limits.ts';
import { brain, defineBrainActions } from './define.ts';
import { BRAIN_RULE } from './rules.ts';

export const editBrain = brain.action({
  permission: AUTHZ.brain.edit,
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [],
  description: 'edit brain content',
});

export const commentOnBrain = brain.action({
  permission: AUTHZ.brain.comment,
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [],
  description: 'read and write comments',
});

export const shareBrain = brain.action({
  permission: AUTHZ.brain.share,
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [],
  description: 'share the brain with active workspace members',
});

export const manageBrainOwners = brain.action({
  permission: AUTHZ.brain.manageOwners,
  blockedWhen: [],
  limitedBy: [],
  description: 'manage brain Owners and change the audience',
});

export const deleteBrain = brain.action({
  permission: AUTHZ.brain.delete,
  blockedWhen: [],
  limitedBy: [],
  description: 'delete the brain or publish its pages',
});

export const renameBrain = brain.action({
  permission: AUTHZ.brain.rename,
  blockedWhen: [],
  limitedBy: [],
  description: 'rename the brain or change its alias',
});

export const createDocuments = brain.action({
  permission: AUTHZ.brain.createDocuments,
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [PLAN_LIMIT.documentStorage],
  description: 'create documents',
});

export const uploadFiles = brain.action({
  permission: AUTHZ.brain.upload,
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [PLAN_LIMIT.assetStorage],
  description: 'upload files and add other assets',
});

export const manageExistingAccess = brain.action({
  permission: AUTHZ.brain.manageExistingAccess,
  blockedWhen: [],
  limitedBy: [],
  description: 'change or remove existing access to the brain',
});

export const importIntoBrain = brain.action({
  permission: AUTHZ.brain.import,
  blockedWhen: [BRAIN_RULE.isWorkspaceUnpaid],
  limitedBy: [PLAN_LIMIT.documentStorage],
  description: 'start an import into the brain',
});

export const BRAIN_REFUSAL_ONLY_ACTIONS = {
  manageExistingAccess,
  import: importIntoBrain,
} as const;

export const UNREPORTED_BRAIN_PERMISSIONS = {
  view: 'Opening the brain at all; a reply about it already says so.',
} as const;

export const BRAIN_ACTION_REGISTRY = defineBrainActions(
  UNREPORTED_BRAIN_PERMISSIONS,
  [manageExistingAccess, importIntoBrain],
  [
    editBrain,
    commentOnBrain,
    shareBrain,
    manageBrainOwners,
    deleteBrain,
    renameBrain,
    createDocuments,
    uploadFiles,
  ],
);

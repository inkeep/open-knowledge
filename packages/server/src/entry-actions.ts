import {
  type BrainActionDeclaration,
  type DeclaredBrainAction,
  declaredBrainPermission,
  getPublicApiMeta,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainActionAccess, BrainPermissionAccess } from './brain-action-authority.ts';

export class UndeclaredBrainActionError extends Error {
  constructor() {
    super('The operation declares no brain permission to lease');
    this.name = 'UndeclaredProjectActionError';
  }
}

export function declaredLease(
  access: BrainPermissionAccess,
  declaration: BrainActionDeclaration | undefined,
): BrainActionAccess | undefined {
  const permission = declaredBrainPermission(declaration);
  return permission === undefined
    ? undefined
    : Object.freeze({
        permission,
        require: () => access.require(permission),
        requireView: () => access.require('can_view'),
      });
}

export function declaredActionAccess(
  access: BrainPermissionAccess,
  declaration: BrainActionDeclaration | undefined,
): BrainActionAccess {
  const lease = declaredLease(access, declaration);
  if (lease === undefined) throw new UndeclaredBrainActionError();
  return lease;
}

export function routeDeclaration(
  procedure: Parameters<typeof getPublicApiMeta>[0],
): BrainActionDeclaration {
  const permission = getPublicApiMeta(procedure)?.permission;
  if (permission === undefined) throw new Error('The route declares no permission');
  return permission;
}

const COLLABORATION_EDIT = {
  resource: 'document',
  action: 'edit',
} as const satisfies DeclaredBrainAction;

const brains = publicApiContract.brains;
const IMPORT_FILE = routeDeclaration(brains.files.import);

export const PAGE_ROUTES = {
  createFolder: routeDeclaration(brains.folders.create),
  createPage: IMPORT_FILE,
  undo: routeDeclaration(brains.documents.undo),
  move: routeDeclaration(brains.folders.move),
  delete: routeDeclaration(brains.folders.delete),
  duplicate: routeDeclaration(brains.folders.duplicate),
  restoreVersion: routeDeclaration(brains.documents.versions.restore),
} as const satisfies Record<string, BrainActionDeclaration>;

export const ENTRY_ACTIONS = {
  execCommand: IMPORT_FILE,
  collaborationEdit: COLLABORATION_EDIT,
  brainImport: IMPORT_FILE,
  comments: routeDeclaration(brains.comments.create),
  upload: routeDeclaration(brains.uploads.create),
  importDocument: IMPORT_FILE,
} as const satisfies Record<string, BrainActionDeclaration>;

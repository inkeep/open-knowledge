import {
  BrainActionDeniedError,
  type DeclaredBrainAction,
  declaredBrainAction,
  declaredBrainActionPermission,
  editBrain,
  getPublicApiMeta,
} from '@inkeep/openknowledge-core/public-api';
import {
  type BrainActionDenial,
  brainActionDenial,
  documentActionDenial,
} from '@inkeep/openknowledge-core/public-api/capabilities';
import { ORPCError } from '@orpc/server';
import type { BrainActionAccess, BrainPermissionAccess } from '../brain-action-authority.ts';
import { publicActionRefusalError } from '../public-brain-actions.ts';
import { StorageLimitReachedError } from '../storage/brain-capacity.ts';
import type { BrainPublicAuthorization } from './brain-authorization.ts';
import { operationError } from './operations.ts';

type Resolved = Extract<BrainPublicAuthorization, { outcome: 'resolved' }>;

export class UncheckedBrainActionError extends Error {
  constructor() {
    super('The host checks brain actions but gave no access decision');
    this.name = 'UncheckedBrainActionError';
  }
}

const storageRefusalErrors = {
  BAD_REQUEST: undefined,
  NOT_FOUND: undefined,
  STORAGE_LIMIT_REACHED: undefined,
};

function refusalScope(declared: DeclaredBrainAction) {
  return declared.resource === 'document' ? 'document' : 'project';
}

function denialError(declared: DeclaredBrainAction, denial: BrainActionDenial): unknown {
  switch (denial.refusal) {
    case 'permission':
      return publicActionRefusalError(
        new BrainActionDeniedError('permission', {
          permission: denial.permission,
          reasons: denial.reasons,
        }),
        { scope: refusalScope(declared) },
      );
    case 'storage':
      return operationError(storageRefusalErrors, new StorageLimitReachedError(denial.limit));
  }
}

async function appliedAuthorization(
  declared: DeclaredBrainAction,
  getAuthorization: NonNullable<Resolved['getAuthorization']>,
) {
  try {
    const applied = await getAuthorization();
    applied.assertCurrent();
    return applied;
  } catch (error) {
    const cause = error instanceof ORPCError ? error.cause : error;
    if (cause instanceof BrainActionDeniedError)
      throw publicActionRefusalError(
        cause.reason === 'permission'
          ? cause
          : new BrainActionDeniedError(cause.reason, {
              permission: declaredBrainActionPermission(declared),
              cause,
            }),
        { scope: refusalScope(declared) },
      );
    throw error;
  }
}

export interface GuardedAuthorization {
  readonly resourceAccess?: Resolved['resourceAccess'];
  readonly getAuthorization?: Resolved['getAuthorization'];
  readonly actionAccess?: BrainPermissionAccess | BrainActionAccess;
}

const BRAIN_EDIT: DeclaredBrainAction = {
  resource: 'brain',
  storageLimit: 'guard',
  action: editBrain.name,
};

function refusedForPermission(error: unknown): boolean {
  return (
    error instanceof ORPCError &&
    error.cause instanceof BrainActionDeniedError &&
    error.cause.reason === 'permission'
  );
}

export interface BrainActionCaller {
  readonly resourceAccess?: Resolved['resourceAccess'];
  readonly getAuthorization?: Resolved['getAuthorization'];
  readonly actor: { readonly actionAccess?: BrainActionAccess };
}

export async function mayEditBrain(caller: BrainActionCaller): Promise<boolean> {
  try {
    await guardBrainAction(BRAIN_EDIT, {
      resourceAccess: caller.resourceAccess,
      getAuthorization: caller.getAuthorization,
      actionAccess: caller.actor.actionAccess,
    });
    return true;
  } catch (error) {
    if (refusedForPermission(error)) return false;
    throw error;
  }
}

export async function guardDeclaredBrainAction(
  procedure: Parameters<typeof getPublicApiMeta>[0],
  authorization: GuardedAuthorization,
): Promise<void> {
  const declared = declaredBrainAction(getPublicApiMeta(procedure)?.permission);
  if (declared !== undefined) await guardBrainAction(declared, authorization);
}

export async function guardBrainAction(
  declared: DeclaredBrainAction,
  authorization: GuardedAuthorization,
): Promise<void> {
  if (authorization.resourceAccess?.scope === 'documents') return;
  const { getAuthorization } = authorization;
  if (getAuthorization === undefined) {
    if (authorization.actionAccess === undefined) return;
    throw new UncheckedBrainActionError();
  }
  const { decision, workspaceReadOnly, limits } = await appliedAuthorization(
    declared,
    getAuthorization,
  );
  const denial =
    declared.resource === 'brain'
      ? brainActionDenial(
          { kind: 'role', role: decision.role, workspaceReadOnly, limits },
          declared,
        )
      : documentActionDenial(
          { kind: 'brain_role', role: decision.role, workspaceReadOnly },
          declared.action,
        );
  if (denial !== undefined) throw denialError(declared, denial);
}

import {
  BRAIN_ACCESS_CAUSE_CODES,
  BrainActionDeniedError,
  GrantedDocumentActionDeniedError,
  type KnownActionRefusalReason,
  type NotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import type {
  BrainActionAccess,
  BrainActionAuthority,
  DocumentActionAccess,
  DocumentRequestAccess,
} from './brain-action-authority.ts';
import { BRAIN_NOT_FOUND_MESSAGE } from './public-api/brain-ownership.ts';
import { publicActionRefusalError } from './public-brain-actions.ts';

type Permission = 'can_view' | 'can_edit' | 'can_comment';
type Access = DocumentRequestAccess & { readonly documentAccess: DocumentActionAccess };
type Target = { readonly documentId: string | undefined; readonly exists: boolean };

const PERMISSION_CAUSES: ReadonlySet<string> = new Set(
  BRAIN_ACCESS_CAUSE_CODES.filter(
    (code) => code !== 'BRAIN_ACTION_SUPERSEDED' && code !== 'BRAIN_ACTION_STALE',
  ),
);

function isDocumentPermissionDenied(error: unknown): boolean {
  return error instanceof BrainActionDeniedError
    ? error.reason === 'permission'
    : error instanceof ORPCError &&
        (PERMISSION_CAUSES.has(error.code) ||
          (error.code === 'FORBIDDEN' &&
            (error.data?.reason === undefined || error.data.reason === 'permission')));
}

export function documentActionRefusal(error: unknown): unknown {
  if (!(error instanceof BrainActionDeniedError)) return error;
  return publicActionRefusalError(error, { scope: 'document' });
}

const NOT_FOUND_MESSAGES = {
  brain: BRAIN_NOT_FOUND_MESSAGE,
  document: 'Document not found',
} as const satisfies Record<NotFoundResource, string>;

function missing(resource: NotFoundResource, cause?: unknown) {
  return new ORPCError('NOT_FOUND', {
    message: NOT_FOUND_MESSAGES[resource],
    data: { resource },
    cause,
  });
}

function current(authority: BrainActionAuthority): BrainActionAuthority {
  return {
    assertCurrent() {
      try {
        authority.assertCurrent();
      } catch (error) {
        throw documentActionRefusal(error);
      }
    },
  };
}

export class UndeclaredDocumentPermissionError extends Error {
  constructor(permission: Permission, declared: string) {
    super(`The file check asked for ${permission}, but the operation declares ${declared}`);
    this.name = 'UndeclaredDocumentPermissionError';
  }
}

function leased(brainAccess: BrainActionAccess, permission: Permission) {
  if (permission === brainAccess.permission) return brainAccess.require();
  if (permission === 'can_view') return brainAccess.requireView();
  throw new UndeclaredDocumentPermissionError(permission, brainAccess.permission);
}

async function inherited(
  brainAccess: BrainActionAccess | undefined,
  permission: Permission,
): Promise<{
  readonly authority?: BrainActionAuthority;
  readonly reasons?: readonly KnownActionRefusalReason[];
}> {
  if (!brainAccess) return {};
  try {
    return { authority: await leased(brainAccess, permission) };
  } catch (error) {
    if (!isDocumentPermissionDenied(error)) throw error;
    const denial = error instanceof ORPCError ? error.cause : error;
    return denial instanceof BrainActionDeniedError && denial.reasons !== undefined
      ? { reasons: denial.reasons }
      : {};
  }
}

export async function requireEffectiveDocumentAuthority(
  access: Access,
  brainAccess: BrainActionAccess | undefined,
  readAnyTarget: () => Target,
  permission: Permission,
): Promise<BrainActionAuthority & { readonly canCreate: boolean; readonly brainWide: boolean }> {
  const readTarget =
    access.scope === 'project'
      ? readAnyTarget
      : (): Target => {
          const target = readAnyTarget();
          return target.documentId !== undefined && access.grantedDocumentIds.has(target.documentId)
            ? target
            : { documentId: undefined, exists: false };
        };
  let brainReasons: readonly KnownActionRefusalReason[] | undefined;
  try {
    const brainGrant = access.scope === 'project' ? await inherited(brainAccess, permission) : {};
    brainReasons = brainGrant.reasons;
    const project = brainGrant.authority;
    if (!project) await access.documentAccess.assertRequestCurrent();
    const target = readTarget();
    let authority: BrainActionAuthority;
    if (project) authority = project;
    else {
      if (!target.documentId || !target.exists) {
        if (access.scope === 'project' && permission === 'can_edit')
          throw new BrainActionDeniedError('permission', {
            permission,
            reasons: brainGrant.reasons,
          });
        throw missing('brain');
      }
      const document = await access.documentAccess
        .requireDocument(target.documentId, permission)
        .then((authority) => {
          authority.assertCurrent();
          return authority;
        })
        .catch(async (error: unknown) => {
          await access.documentAccess.assertRequestCurrent();
          const cause = error instanceof ORPCError ? error.cause : error;
          if (cause instanceof GrantedDocumentActionDeniedError) throw cause;
          if (cause instanceof BrainActionDeniedError && cause.reason !== 'permission')
            throw missing('brain', error);
          throw error;
        });
      if (document.documentId !== target.documentId) throw missing('brain');
      authority = document;
    }
    const wrapped = current(authority);
    const result = {
      canCreate: project !== undefined && permission === 'can_edit',
      brainWide: project !== undefined,
      assertCurrent() {
        if (target.documentId !== undefined && readTarget().documentId !== target.documentId)
          throw missing(project ? 'document' : 'brain');
        wrapped.assertCurrent();
      },
    };
    if (project) result.assertCurrent();
    else if (target.documentId !== readTarget().documentId) throw missing('brain');
    return result;
  } catch (error) {
    if (!isDocumentPermissionDenied(error)) throw documentActionRefusal(error);
    if (permission === 'can_view') throw missing('brain', error);
    await requireEffectiveDocumentAuthority(access, brainAccess, readAnyTarget, 'can_view');
    throw documentActionRefusal(
      brainReasons === undefined
        ? error
        : new BrainActionDeniedError('permission', {
            permission,
            reasons: brainReasons,
            cause: error,
          }),
    );
  }
}

import type { BrainActionDeniedError } from './brain-action-denied.ts';
import type { BrainAuthorizationRefusalReason } from './brain-content-schemas.ts';
import {
  type BrainActionPermission,
  brainPermissionAccess,
  brainPermissionAction,
  brainPermissionRoles,
  WORKSPACE_READ_ONLY_REASON,
} from './brain-permissions.ts';
import { blockedOnlyBy, type KnownActionRefusalReason } from './capabilities.ts';
import type { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';

const refusals = {
  credential: {
    status: 401,
    identityCode: 'brain-action-credential',
    title: 'Current brain credentials are required.',
    code: 'UNAUTHORIZED',
    retryable: false,
    message: 'Sign in again or re-authorize your client to access this brain.',
  },
  permission: {
    status: 403,
    identityCode: 'brain-action-permission',
    title: 'You do not have permission to perform this action.',
    code: 'FORBIDDEN',
    retryable: false,
    message: 'Ask a brain Owner or Editor to grant the required brain permission.',
  },
  superseded: {
    status: 403,
    identityCode: 'brain-action-superseded',
    title: 'Brain access changed. Check current access before retrying.',
    code: 'FORBIDDEN',
    retryable: false,
    message: 'Brain access changed. Ask a brain Owner to confirm your access before retrying.',
  },
  stale: {
    status: 503,
    identityCode: 'brain-action-stale',
    title: 'Current brain permission could not be confirmed. Retry shortly.',
    code: 'SERVICE_UNAVAILABLE',
    retryable: true,
    message: 'Current brain permission could not be confirmed. Retry shortly.',
  },
} as const satisfies {
  [Reason in BrainAuthorizationRefusalReason]: {
    status: 401 | 403 | 503;
    identityCode: `brain-action-${Reason}`;
    title: string;
    code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'SERVICE_UNAVAILABLE';
    retryable: boolean;
    message: string;
  };
};

const documentMessages = {
  credential: 'Sign in again or re-authorize your client to access this document.',
  permission: 'Ask someone who can share this document to grant the required permission.',
  superseded:
    'Document access changed. Ask someone who can share this document to confirm your access before retrying.',
  stale: 'Current document permission could not be confirmed. Retry shortly.',
} satisfies Record<BrainAuthorizationRefusalReason, string>;

function brainPermissionMessage(permission: BrainActionPermission): string {
  const action = brainPermissionAction(permission);
  const access = brainPermissionAccess(action);
  const onlyOwners = brainPermissionRoles(action).every((role) => role === 'owner');
  return onlyOwners
    ? 'Only a brain Owner can do this.'
    : `This action needs ${access}. Ask a brain Owner or Editor to grant it.`;
}

const DOCUMENT_SHARE_ONLY_MESSAGE =
  'A document share gives you view access only. A brain Owner can give a workspace member a role that allows editing, commenting and sharing.';

function permissionMessage(
  permission: BrainActionPermission,
  scope: 'project' | 'document',
  firstReason: KnownActionRefusalReason | undefined,
): string {
  if (scope === 'project' || firstReason === 'insufficient_role')
    return brainPermissionMessage(permission);
  const remedy =
    firstReason === 'document_share_only'
      ? DOCUMENT_SHARE_ONLY_MESSAGE
      : documentMessages.permission;
  return `This action needs ${brainPermissionAccess(brainPermissionAction(permission))}. ${remedy}`;
}

const readOnlyMessages = {
  project: 'This workspace is read-only until a workspace owner subscribes in Billing.',
  document: "This document's workspace is read-only until a workspace owner subscribes in Billing.",
} as const;

export function workspaceReadOnlyMessage<Scope extends keyof typeof readOnlyMessages>(
  scope: Scope,
): (typeof readOnlyMessages)[Scope] {
  return readOnlyMessages[scope];
}

export function actionRefusalOf(reason: BrainAuthorizationRefusalReason) {
  return refusals[reason];
}

export function actionRefusalDetails(
  error: BrainActionDeniedError,
  options: { scope?: 'project' | 'document'; principalRead?: boolean } = {},
) {
  const refusal = refusals[error.reason];
  const scope = options.scope ?? 'project';
  const reasons = error.reason === 'permission' ? error.reasons : undefined;
  const message = blockedOnlyBy(reasons, WORKSPACE_READ_ONLY_REASON)
    ? readOnlyMessages[scope]
    : error.reason === 'permission' && error.permission
      ? permissionMessage(error.permission, scope, reasons?.[0])
      : scope === 'document'
        ? documentMessages[error.reason]
        : refusal.message;
  const transient = options.principalRead === true && error.reason === 'superseded';
  return {
    ...refusal,
    status: transient ? (503 as const) : refusal.status,
    code: transient ? ('SERVICE_UNAVAILABLE' as const) : refusal.code,
    retryable: transient || refusal.retryable,
    ...(reasons === undefined ? {} : { reasons }),
    message,
  };
}

export type BrainAccessCauseCode = (typeof BRAIN_ACCESS_CAUSE_CODES)[number];

const LEADING_REASON_CAUSES: Readonly<Record<string, BrainAccessCauseCode>> = {
  insufficient_role: 'INSUFFICIENT_ROLE',
  workspace_read_only: 'WORKSPACE_READ_ONLY',
  document_share_only: 'DOCUMENT_SHARE_ONLY',
  brain_setting_up: 'BRAIN_SETTING_UP',
  brain_reopening: 'BRAIN_REOPENING',
  brain_creation_failed: 'BRAIN_CREATION_FAILED',
  storage_limit_reached: 'STORAGE_LIMIT_REACHED',
};

export interface BrainAccessCause {
  readonly code: BrainAccessCauseCode | 'UNAUTHORIZED';
  readonly message: string;
  readonly data:
    | {
        readonly permission?: BrainActionPermission;
        readonly reasons?: readonly KnownActionRefusalReason[];
      }
    | undefined;
}

function permissionCause(reasons: readonly KnownActionRefusalReason[] | undefined) {
  const leading = reasons?.[0];
  return (
    (leading === undefined ? undefined : LEADING_REASON_CAUSES[leading]) ?? 'INSUFFICIENT_ROLE'
  );
}

export function brainAccessCause(
  error: BrainActionDeniedError,
  options: { scope?: 'project' | 'document'; principalRead?: boolean } = {},
): BrainAccessCause {
  const { message, reasons } = actionRefusalDetails(error, options);
  const permission = error.permission === undefined ? undefined : { permission: error.permission };
  switch (error.reason) {
    case 'credential':
      return { code: 'UNAUTHORIZED', message, data: undefined };
    case 'stale':
      return { code: 'BRAIN_ACTION_STALE', message, data: permission };
    case 'superseded':
      return {
        code: options.principalRead === true ? 'BRAIN_ACTION_STALE' : 'BRAIN_ACTION_SUPERSEDED',
        message,
        data: permission,
      };
    case 'permission': {
      const code = permissionCause(reasons);
      if (code === 'STORAGE_LIMIT_REACHED') return { code, message, data: undefined };
      const carriedPermission = code === 'BRAIN_SETTING_UP' ? undefined : permission;
      return {
        code,
        message,
        data:
          carriedPermission === undefined && reasons === undefined
            ? undefined
            : { ...carriedPermission, ...(reasons === undefined ? {} : { reasons }) },
      };
    }
  }
}

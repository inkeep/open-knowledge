import {
  causeError,
  FOLDER_SYNC_IDENTITY_REQUIRED_MEANING,
  FOLDER_SYNC_REFUSAL_REACTIONS,
  type FolderSyncAdmissionRefusal,
  folderSyncRefusalClass,
  folderSyncWireName,
  OPERATION_REFUSAL_PROBLEM_TYPES,
} from '@inkeep/openknowledge-core/public-api';
import { problem } from '../http/problem.ts';
import type { FolderSyncAdmission } from './admission.ts';

const FOLDER_SYNC_REFUSAL_STATUS = 409;

function folderSyncRefusalData(refusal: FolderSyncAdmissionRefusal) {
  const reason = folderSyncWireName(folderSyncRefusalClass(refusal));
  return { reason, folderSyncRefusal: folderSyncWireName(refusal), committed: false as const };
}

export function folderSyncRefusalProblem(refusal: FolderSyncAdmissionRefusal): Response {
  const { reason, ...extensions } = folderSyncRefusalData(refusal);
  return problem(
    FOLDER_SYNC_REFUSAL_STATUS,
    `urn:openknowledge:error:${OPERATION_REFUSAL_PROBLEM_TYPES[reason]}`,
    FOLDER_SYNC_REFUSAL_REACTIONS[reason],
    { extensions: reason === 'upgrade_required' ? { reason, ...extensions } : extensions },
  );
}

export function folderSyncRefusalError(refusal: FolderSyncAdmissionRefusal) {
  switch (refusal) {
    case 'protocol-missing':
    case 'protocol-unsupported':
    case 'binding-missing':
    case 'binding-malformed':
    case 'evidence-missing':
      return causeError('UPGRADE_REQUIRED', {
        message: FOLDER_SYNC_REFUSAL_REACTIONS.upgrade_required,
        data: {
          folderSyncRefusal: folderSyncWireName(refusal),
          committed: false,
          reason: 'upgrade_required',
        },
      });
    case 'binding-not-found':
    case 'binding-revoked':
    case 'stale-incarnation':
      return causeError('FOLDER_SYNC_BINDING_NOT_CURRENT', {
        message: FOLDER_SYNC_REFUSAL_REACTIONS.binding_not_current,
        data: { folderSyncRefusal: folderSyncWireName(refusal), committed: false },
      });
    case 'operation-required':
      return causeError('FOLDER_SYNC_OPERATION_REQUIRED', {
        message: FOLDER_SYNC_REFUSAL_REACTIONS.operation_required,
        data: { folderSyncRefusal: folderSyncWireName(refusal), committed: false },
      });
  }
}

export function folderSyncIdentityRequiredError() {
  return causeError('FOLDER_SYNC_IDENTITY_REQUIRED', {
    message: FOLDER_SYNC_IDENTITY_REQUIRED_MEANING,
    data: { committed: false },
  });
}

export type FolderSyncPathAdmission = Pick<FolderSyncAdmission, 'admitRequest'>;

export async function admitFolderSyncPathRequest(
  admission: FolderSyncPathAdmission | undefined,
  context: {
    readonly request: Request;
    readonly actor: { readonly actor: { readonly id: string } };
  },
): Promise<void> {
  const refusal = await admission?.admitRequest(
    context.request.headers,
    context.actor.actor.id,
    'legacy-path',
  );
  if (refusal !== undefined) throw folderSyncRefusalError(refusal);
}

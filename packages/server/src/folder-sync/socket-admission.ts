import {
  type beforeSyncPayload,
  type Extension,
  OutgoingMessage,
  type onAuthenticatePayload,
} from '@hocuspocus/server';
import { folderSyncSocketRefusal } from '@inkeep/openknowledge-core/public-api';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { HocuspocusAuthCancellation } from '../auth-token-schema.ts';
import { parseRoomName } from '../room-name.ts';
import { getLogger } from '../runtime-logger.ts';
import type {
  FolderSyncAdmission,
  FolderSyncAdmissionRefusal,
  FolderSyncConnectionEvidence,
} from './admission.ts';

const FOLDER_SYNC_SOCKET_STATE = Symbol('folder-sync-socket-state');

interface FolderSyncSocketState {
  evidence: FolderSyncConnectionEvidence;
  revision: number;
}

type StateCarrier = { [FOLDER_SYNC_SOCKET_STATE]?: FolderSyncSocketState } | undefined;

export function folderSyncPurposeOf(
  context: unknown,
): FolderSyncConnectionEvidence['purpose'] | undefined {
  return (context as StateCarrier)?.[FOLDER_SYNC_SOCKET_STATE]?.evidence.purpose;
}

class FolderSyncSocketRefusal extends Error {
  readonly refusal: FolderSyncAdmissionRefusal;
  readonly reason: string;

  constructor(refusal: FolderSyncAdmissionRefusal) {
    const { reason } = folderSyncSocketRefusal(refusal);
    super(`Folder sync client refused: ${reason}`);
    this.name = 'FolderSyncSocketRefusal';
    this.refusal = refusal;
    this.reason = reason;
  }
}

function changesDocument(document: Y.Doc, update: Uint8Array): boolean {
  try {
    return !Y.snapshotContainsUpdate(Y.snapshot(document), update);
  } catch {
    return true;
  }
}

function principalOf(context: unknown): string | undefined {
  const principalId = (context as { principalId?: unknown } | undefined)?.principalId;
  return typeof principalId === 'string' ? principalId : undefined;
}

export function createFolderSyncSocketAdmission(options: {
  readonly admission: FolderSyncAdmission;
  readonly provided: (context: unknown) => FolderSyncConnectionEvidence | undefined;
}): { readonly authenticate: Extension; readonly guard: Extension } {
  const { admission } = options;
  const log = getLogger('folder-sync');
  const current = async (
    state: FolderSyncSocketState,
    principalId: string | undefined,
  ): Promise<FolderSyncConnectionEvidence> => {
    const revision = admission.revision();
    if (state.evidence.purpose !== 'daemon-folder-sync' || state.revision === revision)
      return state.evidence;
    state.evidence = await admission.revalidate(state.evidence, principalId);
    state.revision = revision;
    return state.evidence;
  };
  const refuse = (
    connection: beforeSyncPayload['connection'],
    documentName: string,
    refusal: FolderSyncAdmissionRefusal,
  ): never => {
    const rejection = new FolderSyncSocketRefusal(refusal);
    log.warn(
      { event: 'folder-sync.socket.refused', reason: refusal, documentName },
      'A folder sync client without a current protocol identity or binding tried to change a document',
    );
    connection.readOnly = true;
    connection.send(
      new OutgoingMessage(connection.messageAddress)
        .writePermissionDenied(rejection.reason)
        .toUint8Array(),
    );
    throw rejection;
  };
  return {
    authenticate: {
      extensionName: 'folder-sync-socket-admission',
      async onAuthenticate(payload: onAuthenticatePayload) {
        if (parseRoomName(payload.documentName).kind === 'system') return;
        const evidence =
          options.provided(payload.context) ??
          (await admission.classify(payload.requestHeaders, principalOf(payload.context)));
        if (payload.connectionConfig.isCancelled?.()) throw new HocuspocusAuthCancellation();
        if (admission.refusal(evidence, 'document-socket') !== undefined)
          payload.connectionConfig.readOnly = true;
        const state: FolderSyncSocketState = { evidence, revision: admission.revision() };
        return { [FOLDER_SYNC_SOCKET_STATE]: state };
      },
    },
    guard: {
      extensionName: 'folder-sync-socket-guard',
      async beforeSync({ documentName, document, connection, type, payload }: beforeSyncPayload) {
        if (type !== messageYjsSyncStep2 && type !== messageYjsUpdate) return;
        if (parseRoomName(documentName).kind === 'system') return;
        if (admission.enforcement === 'off') return;
        const state = (connection.context as StateCarrier)?.[FOLDER_SYNC_SOCKET_STATE];
        const evidence: FolderSyncConnectionEvidence =
          state === undefined
            ? { purpose: 'unverified' }
            : await current(state, principalOf(connection.context));
        const refusal = admission.refusal(evidence, 'document-socket');
        if (refusal === undefined || !changesDocument(document, payload)) return;
        refuse(connection, documentName, refusal);
      },
    },
  };
}

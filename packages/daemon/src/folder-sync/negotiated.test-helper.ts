import { FOLDER_SYNC_PROTOCOL } from '@inkeep/openknowledge-core/public-api';
import { OPERATION_VARIANTS } from '../approved-batch.ts';
import type { FolderSyncApi } from './api.ts';
import { FolderSyncIdentitySlot } from './identity.ts';
import type { FolderSyncProtocolConfig } from './wiring.ts';

export function negotiatedFolderSync(): FolderSyncProtocolConfig {
  const unanswered = async (): Promise<never> => {
    throw new Error('this Cloud answers only folder sync negotiation');
  };
  const api: FolderSyncApi = {
    projectId: 'negotiated',
    capabilities: async () => ({
      protocol: FOLDER_SYNC_PROTOCOL,
      operations: [...OPERATION_VARIANTS],
    }),
    registerBinding: async (clientBindingId) => ({
      bindingId: 'binding-negotiated',
      clientBindingId,
      incarnationId: 'incarnation-negotiated',
      status: 'active',
    }),
    discardUpload: unanswered,
    replaceBinding: unanswered,
    snapshot: unanswered,
    registerBatch: unanswered,
    stageBatch: unanswered,
    putPage: unanswered,
    finalizeBatch: unanswered,
    getBatch: unanswered,
    sealBatch: unanswered,
    acknowledgeBatch: unanswered,
    execute: unanswered,
  };
  return { identity: new FolderSyncIdentitySlot(), api };
}

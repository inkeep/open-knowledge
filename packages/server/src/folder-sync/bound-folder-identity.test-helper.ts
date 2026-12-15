import { FOLDER_SYNC_PROTOCOL } from '@inkeep/openknowledge-core/public-api';
import type { BoundFolderIdentity } from './admission.ts';

export function boundFolderIdentityForTest(
  bindingId = '00000000-0000-4000-8000-000000000001',
  incarnationId = '00000000-0000-4000-8000-000000000002',
): BoundFolderIdentity {
  return { protocol: FOLDER_SYNC_PROTOCOL, bindingId, incarnationId } as BoundFolderIdentity;
}

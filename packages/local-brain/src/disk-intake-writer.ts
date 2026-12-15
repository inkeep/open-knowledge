import {
  folderSyncActor,
  personActor,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';

export function diskIntakeWriter(principalId: string, bindingId: string): WriterActor {
  return folderSyncActor(personActor(principalId), bindingId);
}

import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { LOCAL_BRAIN_BACKUPS_FOLDER } from '@inkeep/openknowledge-core/brain-discovery';
import { cloudBrainStorageKey } from '@inkeep/openknowledge-core/cloud-brain-url';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';

export function defaultDaemonStateRoot(): string {
  return join(openKnowledgeUserHomeDir(), 'daemon');
}

export function defaultBackupsRoot(): string {
  return join(openKnowledgeUserHomeDir(), LOCAL_BRAIN_BACKUPS_FOLDER);
}

export function bindingStateDir(serverUrl: string, folder: string): string {
  return join(
    defaultDaemonStateRoot(),
    createHash('sha256')
      .update(`${cloudBrainStorageKey(serverUrl)}\n${resolve(folder)}`)
      .digest('hex'),
  );
}

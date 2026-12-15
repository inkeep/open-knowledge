import { brainKey } from '@inkeep/openknowledge-core/names';
import { pageBrain } from '@/lib/storage-scope';

export function resolveCommentDraftBackendId(): string | undefined {
  const brain = pageBrain();
  switch (brain?.kind) {
    case 'cloud':
      return brain.brain.account.server;
    case 'local':
      return brainKey(brain.brain);
    case 'lone-file':
    case undefined:
      return undefined;
  }
}

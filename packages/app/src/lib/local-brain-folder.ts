import { publicApiBrainId } from './brain-capabilities';
import type { Brain } from './brain-paths';
import { connectBrainPublicApi } from './public-api-client';

export function folderPathSeparator(folder: string): Brain['pathSeparator'] {
  return folder.startsWith('/') ? '/' : '\\';
}

export async function readShownLocalBrainFolder(): Promise<Brain | undefined> {
  const brainId = publicApiBrainId();
  const api = await connectBrainPublicApi({ validation: 'full' });
  if (brainId === null || api === undefined) return undefined;
  const brain = await api.brains.get({ brainId });
  if (brain.kind !== 'local') return undefined;
  return { contentDir: brain.folder, pathSeparator: folderPathSeparator(brain.folder) };
}

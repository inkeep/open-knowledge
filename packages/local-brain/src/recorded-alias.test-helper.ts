import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { recordImportedBrain } from './brain-metadata.ts';

export async function recordedAlias(
  brainsRoot: string,
  brainId: string,
  folderName: string,
): Promise<string> {
  await mkdir(join(brainsRoot, brainId), { recursive: true });
  const { alias } = await recordImportedBrain({
    projectsRoot: brainsRoot,
    projectId: brainId,
    contentRoot: join('/work', folderName),
  });
  if (alias === undefined) throw new Error(`Expected ${brainId} to be given an alias`);
  return alias;
}

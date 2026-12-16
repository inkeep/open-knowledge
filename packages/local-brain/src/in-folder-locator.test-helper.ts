import { mkdir, rename } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { brainLocatorPath } from './locator-read.ts';

export async function useEarlierFolderLocator(folder: string): Promise<void> {
  const marker = brainLocatorPath(folder);
  const directory = join(folder, '.openknowledge', 'local');
  await mkdir(directory, { recursive: true });
  await rename(marker, join(directory, basename(marker)));
}

import { join } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateIsExternal } from '@inkeep/openknowledge-core/brain-discovery';
import { tracedWriteFile } from '@inkeep/openknowledge-server';
import { safeMetadataDirectory } from './locator.ts';

const LOCAL_IGNORE_FILE = '.gitignore';
export const IGNORE_EVERYTHING = '*\n';
const LOCAL_STATE_SEGMENTS: readonly string[] = [OPENKNOWLEDGE_DIR, LOCAL_DIR];

async function ignoreEverythingIn(directory: string): Promise<void> {
  try {
    await tracedWriteFile(join(directory, LOCAL_IGNORE_FILE), IGNORE_EVERYTHING, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
  }
}

export async function ignoreLocalStateDir(brainDir: string): Promise<void> {
  const directory = await safeMetadataDirectory(brainDir, LOCAL_STATE_SEGMENTS, true);
  if (!brainStateIsExternal(brainDir)) await ignoreEverythingIn(directory);
}

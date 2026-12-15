import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  EARLIER_LOCAL_PROJECTS_FOLDER,
  LOCAL_BRAINS_FOLDER,
  localBrainsFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import { serverLockClaimed, tracedRename, tracedSymlinkSync } from '@inkeep/openknowledge-server';
import { isMissingPathError } from './locator.ts';

export type LocalBrainsFolderMove =
  | { readonly outcome: 'moved'; readonly from: string; readonly to: string }
  | {
      readonly outcome: 'moved-without-link';
      readonly from: string;
      readonly to: string;
      readonly error: unknown;
    }
  | { readonly outcome: 'not-needed' }
  | { readonly outcome: 'brain-open'; readonly heldBy: string };

function entriesOf(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

export async function moveLocalBrainsFolder(stateRoot: string): Promise<LocalBrainsFolderMove> {
  const from = join(stateRoot, EARLIER_LOCAL_PROJECTS_FOLDER);
  if (localBrainsFolder(stateRoot) !== from) return { outcome: 'not-needed' };
  const locks = FolderLock.holdEvery(stateRoot);
  if ('heldBy' in locks) return { outcome: 'brain-open', heldBy: locks.heldBy };
  try {
    for (const name of entriesOf(from)) {
      const directory = join(from, name);
      if (serverLockClaimed(directory)) return { outcome: 'brain-open', heldBy: directory };
    }
    const to = join(stateRoot, LOCAL_BRAINS_FOLDER);
    await tracedRename(from, to);
    try {
      tracedSymlinkSync(process.platform === 'win32' ? to : LOCAL_BRAINS_FOLDER, from, 'junction');
    } catch (error) {
      return { outcome: 'moved-without-link', from, to, error };
    }
    return { outcome: 'moved', from, to };
  } finally {
    locks.release();
  }
}

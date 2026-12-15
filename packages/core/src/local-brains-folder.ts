import { statSync } from 'node:fs';
import { join } from 'node:path';

import { LOCAL_DIR } from './constants/openknowledge-dir.ts';
import { LOCAL_IMPORT_PROGRESS_FILE } from './schemas/local-import-progress.ts';

export const LOCAL_BRAINS_FOLDER = 'brains';

export const LOCAL_BRAIN_BACKUPS_FOLDER = 'backups';

export const EARLIER_LOCAL_PROJECTS_FOLDER = 'projects';

function folderInUse(folder: string): boolean {
  try {
    return statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return true;
  }
}

export function localBrainsFolder(stateRoot: string): string {
  const folder = join(stateRoot, LOCAL_BRAINS_FOLDER);
  if (folderInUse(folder)) return folder;
  const earlier = join(stateRoot, EARLIER_LOCAL_PROJECTS_FOLDER);
  return folderInUse(earlier) ? earlier : folder;
}

export function localBrainDirectory(stateRoot: string, brainId: string): string {
  return join(localBrainsFolder(stateRoot), brainId);
}

export function importProgressPath(brainDirectory: string): string {
  return join(brainDirectory, LOCAL_DIR, LOCAL_IMPORT_PROGRESS_FILE);
}

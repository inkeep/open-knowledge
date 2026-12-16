import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  brainLocatorFileNames,
  LOCAL_DIR,
  OPENKNOWLEDGE_BRAIN_MARKER,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core';
import {
  brainLockDir,
  hasBrainSettingsCopy,
  hasExternalBrainState,
} from '@inkeep/openknowledge-core/brain-discovery';
import { type CloudFolderBinding, findCloudFolderBinding } from '@inkeep/openknowledge-core/server';
import { folderHostServing } from '@inkeep/openknowledge-local-brain';

export interface StartingPlace {
  readonly cwd: string;
  readonly unimported?: string;
  readonly synced?: CloudFolderBinding;
}

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function findStartupFolder(startupCwd: string, stateRoot?: string): string | undefined {
  let root = canonical(startupCwd);
  const binding = findCloudFolderBinding(root, stateRoot);
  while (true) {
    const configPath = join(root, OPENKNOWLEDGE_BRAIN_MARKER);
    if (hasExternalBrainState(root) || hasBrainSettingsCopy(root) || existsSync(configPath)) {
      if (binding && canonical(binding.folder) === root) return undefined;
      const localDir = brainLockDir(root);
      const [locator, earlierLocator] = brainLocatorFileNames();
      if (
        [locator, earlierLocator, locator].some(
          (name) =>
            lstatSync(join(localDir, name), { throwIfNoEntry: false }) ||
            lstatSync(join(root, OPENKNOWLEDGE_DIR, LOCAL_DIR, name), { throwIfNoEntry: false }),
        ) ||
        folderHostServing(root)
      )
        return undefined;
      return root;
    }
    const parent = dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
}

export function startingPlaceAt(startupCwd: string, stateRoot?: string): StartingPlace {
  const synced = findCloudFolderBinding(startupCwd, stateRoot);
  const place = { cwd: canonical(startupCwd), ...(synced === undefined ? {} : { synced }) };
  const unimported = findStartupFolder(startupCwd, stateRoot);
  return unimported === undefined ? place : { ...place, unimported };
}

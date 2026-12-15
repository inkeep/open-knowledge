import { resolve } from 'node:path';
import { backgroundWorkingDirectory } from '../utils/background-working-directory.ts';

export function folderServerLaunch(folder: string) {
  const brainRoot = resolve(folder);
  return {
    argument: `--served-folder=${brainRoot}`,
    cwd: process.platform === 'win32' ? backgroundWorkingDirectory() : brainRoot,
  };
}

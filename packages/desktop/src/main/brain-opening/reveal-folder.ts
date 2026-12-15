import { statSync } from 'node:fs';
import type { Shell } from 'electron';

export function revealFolderWith(
  shell: Pick<Shell, 'showItemInFolder'>,
): (folder: string) => boolean {
  return (folder) => {
    if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
    shell.showItemInFolder(folder);
    return true;
  };
}

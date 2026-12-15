import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '../constants/openknowledge-dir.ts';
import { boundedErrnoCode } from '../util/cause-code.ts';
import type { UnreadableStoredSettings } from './service.ts';

export function brainSettingsFilePath(folder: string): string {
  return resolve(folder, OPENKNOWLEDGE_DIR, 'config.yml');
}

export function inspectBrainSettingsPath(
  path: string,
): 'missing' | 'file' | UnreadableStoredSettings {
  let code: string | undefined;
  try {
    const parent = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (parent === undefined) return 'missing';
    if (parent.isDirectory()) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry === undefined) return 'missing';
      if (entry.isFile()) return 'file';
      code = entry.isSymbolicLink() ? 'ELOOP' : entry.isDirectory() ? 'EISDIR' : undefined;
    } else {
      code = parent.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR';
    }
  } catch (error) {
    code = boundedErrnoCode(error);
  }
  return {
    kind: 'unreadable',
    unreadable: {
      file: path,
      line: null,
      column: null,
      message: `The brain settings file ${path} cannot be read${code === undefined ? '' : ` (${code})`}`,
    },
    ...(code === undefined ? {} : { code }),
  };
}

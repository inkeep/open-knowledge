import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import { OPENKNOWLEDGE_BRAIN_MARKER } from '@inkeep/openknowledge-core';
import {
  brainSettingsCopyPath,
  inspectBrainSettingsCopy,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  boundedErrnoCode,
  brainSettingsFilePath,
  inspectBrainSettingsPath,
} from '@inkeep/openknowledge-core/server';
import {
  tracedLinkSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedRmSync,
  tracedWriteFileSync,
} from '@inkeep/openknowledge-server';

const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

export function isBrainSettingsFile(path: string): boolean {
  return path.split(sep).join('/').endsWith(`/${OPENKNOWLEDGE_BRAIN_MARKER}`);
}

function createWithoutReplacing(staged: string, path: string): boolean {
  try {
    tracedLinkSync(staged, path);
    return true;
  } catch (error) {
    const code = boundedErrnoCode(error);
    if (code === 'EEXIST') return false;
    if (code === undefined || !NO_HARD_LINKS.has(code)) throw error;
  }
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return false;
  tracedRenameSync(staged, path);
  return true;
}

function writeAtomically(path: string, bytes: Uint8Array, flag: 'w' | 'wx'): boolean {
  tracedMkdirSync(dirname(path), { recursive: true });
  const staged = `${path}.${randomUUID()}.tmp`;
  tracedWriteFileSync(staged, bytes, { flag: 'wx' });
  try {
    if (flag === 'wx') return createWithoutReplacing(staged, path);
    tracedRenameSync(staged, path);
    return true;
  } finally {
    tracedRmSync(staged, { force: true });
  }
}

export class BrainSettingsCopy {
  readonly #folder: string;
  readonly #file: string;
  readonly #copy: string;

  constructor(brainDir: string) {
    this.#folder = brainDir;
    this.#file = brainSettingsFilePath(brainDir);
    this.#copy = brainSettingsCopyPath(brainDir);
  }

  #saved(): Buffer | undefined {
    const state = inspectBrainSettingsCopy(this.#folder);
    if (state === 'file') return readFileSync(this.#copy);
    if (state === 'missing') return undefined;
    throw new Error(state.unreadable.message);
  }

  refresh(): void {
    if (inspectBrainSettingsPath(this.#file) !== 'file') return;
    const current = readFileSync(this.#file);
    if (this.#saved()?.equals(current)) return;
    writeAtomically(this.#copy, current, 'w');
  }

  seedIfMissing(): void {
    if (inspectBrainSettingsCopy(this.#folder) !== 'missing') return;
    if (inspectBrainSettingsPath(this.#file) !== 'file') return;
    writeAtomically(this.#copy, readFileSync(this.#file), 'wx');
  }

  restoreIfMissing(): boolean {
    if (inspectBrainSettingsPath(this.#file) !== 'missing') return false;
    if (inspectBrainSettingsCopy(this.#folder) !== 'file') return false;
    return writeAtomically(this.#file, readFileSync(this.#copy), 'wx');
  }
}

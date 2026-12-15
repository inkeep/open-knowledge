import { randomUUID } from 'node:crypto';
import {
  mkdir,
  copyFile as nodeCopyFile,
  rename as nodeRename,
  writeFile as nodeWriteFile,
  rm,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { isErrno } from './errno.ts';
import { isWithinFolder, WriteEscapeError } from './folder-escape.ts';

export interface TrashFsAdapter {
  mkdir(dir: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  rm(path: string): Promise<void>;
}

const defaultTrashFs: TrashFsAdapter = {
  mkdir: (dir) =>
    mkdir(dir, { recursive: true, mode: cloudStateDirectoryMode(dir) }).then(() => undefined),
  rename: (from, to) => nodeRename(from, to),
  copyFile: (from, to) => nodeCopyFile(from, to),
  writeFile: (path, content) => nodeWriteFile(path, content, 'utf-8'),
  rm: (path) => rm(path, { force: true }),
};

export function syncTrashDir(stateDir: string): string {
  return join(stateDir, 'trash');
}

export function trashStamp(at: Date = new Date()): string {
  return at.toISOString().replace(/[:.]/g, '-');
}

export interface TrashConfig {
  readonly boundFolder: string;
  readonly trashDir: string;
  readonly fsAdapter?: TrashFsAdapter;
}

export class Trash {
  readonly #boundFolder: string;
  readonly #trashDir: string;
  readonly #fs: TrashFsAdapter;

  constructor(config: TrashConfig) {
    this.#boundFolder = config.boundFolder;
    this.#trashDir = config.trashDir;
    this.#fs = config.fsAdapter ?? defaultTrashFs;
  }

  async recover(relPath: string, absPath: string, assertAdmitted?: () => void): Promise<string> {
    if (!isWithinFolder(absPath, this.#boundFolder)) {
      throw new WriteEscapeError(relPath, 'path-traversal');
    }
    const dest = join(this.#trashDir, randomUUID(), relPath);
    assertAdmitted?.();
    await this.#fs.mkdir(dirname(dest));
    await this.#move(absPath, dest, assertAdmitted);
    return dest;
  }

  async restore(relPath: string, trashed: string): Promise<void> {
    const absPath = join(this.#boundFolder, relPath);
    if (!isWithinFolder(absPath, this.#boundFolder)) {
      throw new WriteEscapeError(relPath, 'path-traversal');
    }
    await this.#move(trashed, absPath);
  }

  async #move(from: string, to: string, assertAdmitted?: () => void): Promise<void> {
    try {
      assertAdmitted?.();
      await this.#fs.rename(from, to);
    } catch (err) {
      if (!isErrno(err, 'EXDEV')) throw err;
      assertAdmitted?.();
      await this.#fs.copyFile(from, to);
      assertAdmitted?.();
      await this.#fs.rm(from);
    }
  }

  preserveBytes(relPath: string, prefix: string, bytes: Uint8Array): Promise<string> {
    return this.#preserveContent(relPath, prefix, bytes);
  }

  preserveText(relPath: string, prefix: string, content: string): Promise<string> {
    return this.#preserveContent(relPath, prefix, content);
  }

  async #preserveContent(
    relPath: string,
    prefix: string,
    content: string | Uint8Array,
  ): Promise<string> {
    const dest = join(this.#trashDir, prefix, relPath);
    await this.#fs.mkdir(dirname(dest));
    await this.#fs.writeFile(dest, content);
    return dest;
  }
}

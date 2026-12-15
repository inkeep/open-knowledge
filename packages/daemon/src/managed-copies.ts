import { createHash } from 'node:crypto';
import { type Dirent, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  tracedMkdirSync,
  tracedRmdirSync,
  tracedUnlinkSync,
  tracedWriteFileSync,
} from '@inkeep/openknowledge-server/fs-traced';
import { pathFold } from './asset-model.ts';
import type { SymlinkCustodyRecord } from './symlink-custody.ts';

export class ManagedCopyPaths {
  #paths = new Set<string>();

  replace(records: readonly SymlinkCustodyRecord[]): void {
    this.#paths = new Set(
      records
        .filter(({ diskForm }) => diskForm === 'managed-copy')
        .map((link) => pathFold(link.relPath)),
    );
  }

  note(link: SymlinkCustodyRecord): void {
    if (link.diskForm === 'managed-copy') this.#paths.add(pathFold(link.relPath));
    else this.#paths.delete(pathFold(link.relPath));
  }

  forget(relPath: string): void {
    this.#paths.delete(pathFold(relPath));
  }

  covers(relPath: string): boolean {
    if (this.#paths.size === 0) return false;
    const fold = pathFold(relPath);
    for (let end = fold.indexOf('/'); end !== -1; end = fold.indexOf('/', end + 1))
      if (this.#paths.has(fold.slice(0, end))) return true;
    return this.#paths.has(fold);
  }
}

export function contentFingerprint(root: string, relPath: string): string | null {
  const path = join(root, relPath);
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats?.isFile() === true) return `file:${digest(readFileSync(path))}`;
  if (stats?.isDirectory() !== true) return null;
  const hash = createHash('sha256');
  const visit = (folder: string, prefix: string): void => {
    for (const entry of copiedEntries(folder)) {
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        hash.update(`d\0${name}\0`);
        visit(join(folder, entry.name), `${name}/`);
      } else hash.update(`f\0${name}\0${digest(readFileSync(join(folder, entry.name)))}\0`);
    }
  };
  visit(path, '');
  return `dir:${hash.digest('hex')}`;
}

export function mirrorContent(root: string, from: string, to: string): void {
  mirror(join(root, from), join(root, to));
}

export function removeContent(root: string, relPath: string): void {
  const path = join(root, relPath);
  if (lstatSync(path).isDirectory()) removeTree(path);
  else tracedUnlinkSync(path);
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function copiedEntries(folder: string): Dirent[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isDirectory())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function mirror(source: string, destination: string): void {
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() === true) return;
  if (lstatSync(source).isFile()) {
    if (existing?.isDirectory() === true) removeTree(destination);
    const bytes = readFileSync(source);
    if (existing?.isFile() !== true || !readFileSync(destination).equals(bytes))
      tracedWriteFileSync(destination, bytes);
    return;
  }
  if (existing?.isFile() === true) tracedUnlinkSync(destination);
  if (existing?.isDirectory() !== true) tracedMkdirSync(destination);
  const wanted = new Map(copiedEntries(source).map((entry) => [entry.name, entry]));
  for (const entry of readdirSync(destination, { withFileTypes: true })) {
    const kept = wanted.get(entry.name);
    if (entry.isSymbolicLink() || kept?.isDirectory() === entry.isDirectory()) continue;
    if (entry.isDirectory()) removeTree(join(destination, entry.name));
    else tracedUnlinkSync(join(destination, entry.name));
  }
  for (const entry of wanted.values())
    mirror(join(source, entry.name), join(destination, entry.name));
}

function removeTree(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) removeTree(child);
    else tracedUnlinkSync(child);
  }
  tracedRmdirSync(path);
}

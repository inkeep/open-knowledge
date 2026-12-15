import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cloudEquivalent, pathFold } from './asset-model.ts';
import { isMissingEntry } from './errno.ts';

export type DiskSpelling =
  | { readonly kind: 'found'; readonly relPath: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'undetermined'; readonly cause: Error };

class UndeterminedEntry extends Error {
  readonly cause: Error;

  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = 'UndeterminedEntry';
    this.cause = cause;
  }
}

function undetermined(err: unknown): never {
  throw new UndeterminedEntry(err instanceof Error ? err : new Error(String(err)));
}

async function entryExists(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch (err) {
    if (isMissingEntry(err)) return false;
    return undetermined(err);
  }
}

async function foldedSibling(absDir: string, segment: string): Promise<string | null> {
  if (segment === '' || segment === '.' || segment === '..') return null;
  if (process.platform === 'win32' && segment.includes('\\')) return null;
  const verbatimExists = await entryExists(join(absDir, segment));
  let names: string[];
  try {
    names = await readdir(absDir);
  } catch (err) {
    if (isMissingEntry(err)) return null;
    return undetermined(err);
  }
  if (verbatimExists && names.includes(segment)) return segment;
  const fold = pathFold(segment);
  const matches = names.filter((name) => pathFold(name) === fold);
  if (matches.length > 0) return matches.length === 1 ? (matches[0] ?? null) : null;
  if (!verbatimExists) return null;
  const aliases = names.filter((name) => cloudEquivalent(name, segment));
  if (aliases.length === 0) return segment;
  return aliases.length === 1 ? (aliases[0] ?? null) : null;
}

async function walkSpelling(root: string, relPath: string): Promise<string | null> {
  const resolved: string[] = [];
  for (const segment of relPath.split('/')) {
    const sibling = await foldedSibling(join(root, ...resolved), segment);
    if (sibling === null) return null;
    resolved.push(sibling);
  }
  return resolved.join('/');
}

export async function resolveDiskSpelling(root: string, relPath: string): Promise<DiskSpelling> {
  try {
    const resolved = await walkSpelling(root, relPath);
    return resolved === null ? { kind: 'absent' } : { kind: 'found', relPath: resolved };
  } catch (err) {
    if (err instanceof UndeterminedEntry) return { kind: 'undetermined', cause: err.cause };
    throw err;
  }
}

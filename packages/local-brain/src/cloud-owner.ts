import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { carryLocalPrincipalId, LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { gitExecutable, isRelativePathOutsideRoot } from '@inkeep/openknowledge-server';

export interface OwnerLocalIds {
  readonly ids: string[];
}

type GitAnswer = 'yes' | 'no' | 'unknown';

function gitEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
}

function askGit(cwd: string, args: readonly string[]): Promise<GitAnswer> {
  return new Promise((resolveAnswer) => {
    execFile(
      gitExecutable(),
      [...args],
      { cwd, env: gitEnvironment(), timeout: 5000, windowsHide: true },
      (error) => {
        if (!error) return resolveAnswer('yes');
        if (error.code === 1) return resolveAnswer('no');
        resolveAnswer('unknown');
      },
    );
  });
}

function hasGitEntry(directory: string): boolean {
  try {
    return lstatSync(join(directory, '.git'), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function insideGitWorkTree(path: string): boolean {
  let cursor = resolve(path);
  for (;;) {
    if (hasGitEntry(cursor)) return true;
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

async function brainIndexMayTrack(folder: string, path: string): Promise<boolean> {
  const rel = relative(folder, path);
  if (isRelativePathOutsideRoot(rel, 'native')) return false;
  const indexed = await askGit(folder, [
    'ls-files',
    '--error-unmatch',
    '--',
    rel.split(sep).join('/'),
  ]);
  if (indexed === 'yes') return true;
  return indexed === 'unknown' && insideGitWorkTree(await realpath(folder));
}

export async function principalFileClaimable(folder: string, path: string): Promise<boolean> {
  if (await brainIndexMayTrack(brainStateRoot(folder), path)) return false;
  const cwd = await realpath(dirname(path));
  const name = basename(path);
  const tracked = await askGit(cwd, ['ls-files', '--error-unmatch', '--', name]);
  if (tracked === 'yes') return false;
  if (tracked === 'unknown') return !insideGitWorkTree(cwd);
  return (await askGit(cwd, ['check-ignore', '-q', '--', name])) === 'yes';
}

async function readPrincipalId(path: string): Promise<string | null> {
  try {
    const stored = JSON.parse(await readFile(path, 'utf8')) as { id?: unknown };
    return typeof stored.id === 'string' ? carryLocalPrincipalId(stored.id) : null;
  } catch {
    return null;
  }
}

async function ownerLocalIdsFrom(folders: readonly string[]): Promise<OwnerLocalIds> {
  const ids = new Set<string>();
  const refusedTracked = new Set<string>();
  for (const folder of folders) {
    const path = join(brainStateRoot(folder), OPENKNOWLEDGE_DIR, LOCAL_DIR, 'principal.json');
    const id = await readPrincipalId(path);
    if (id === null) continue;
    if (await principalFileClaimable(folder, path)) ids.add(id);
    else refusedTracked.add(id);
  }
  for (const id of refusedTracked) ids.delete(id);
  return { ids: [...ids] };
}

export function readOwnerLocalIdsForCloud(options: {
  readonly projectDir: string;
  readonly contentDir: string;
}): Promise<OwnerLocalIds> {
  const brainDir = resolve(options.projectDir);
  const contentDir = resolve(options.contentDir);
  return ownerLocalIdsFrom(contentDir === brainDir ? [brainDir] : [brainDir, contentDir]);
}

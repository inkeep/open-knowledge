import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import type { RootIdentity } from './inventory.ts';
import { type BrainLocator, parseBrainLocator } from './locator-read.ts';

export function importRecordsDirectory(stateRoot: string): string {
  return join(stateRoot, 'imports');
}

export function importMappingPath(stateRoot: string, root: RootIdentity): string {
  const key = createHash('sha256')
    .update(`${root.path}\n${root.device}\n${root.inode}`)
    .digest('hex');
  return join(importRecordsDirectory(stateRoot), `${key}.json`);
}

function readMappingFile(path: string): unknown {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Project mapping is unsafe');
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function readImportMappingSync(
  path: string,
  ceiling: LocatorVersionCeiling,
): BrainLocator | null {
  const raw = readMappingFile(path);
  return raw === undefined ? null : parseBrainLocator(raw, ceiling);
}

export function otherImportMappings(
  stateRoot: string,
  brainId: string,
  current: string | undefined,
) {
  const directory = importRecordsDirectory(stateRoot);
  const found: { path: string; errorMessage?: string }[] = [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return found;
    throw error;
  }
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const path = join(directory, name);
    if (path === current) continue;
    let raw: unknown;
    try {
      raw = readMappingFile(path);
    } catch (error) {
      found.push({ path, errorMessage: String(error) });
      continue;
    }
    if (!raw || typeof raw !== 'object' || !('projectId' in raw) || raw.projectId !== brainId)
      continue;
    found.push({ path });
  }
  return found;
}

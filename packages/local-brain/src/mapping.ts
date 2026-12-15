import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { tracedMkdir, tracedRename, tracedRm, tracedWriteFile } from '@inkeep/openknowledge-server';
import { type BrainLocator, parseBrainLocator } from './locator.ts';

export { importMappingPath, readImportMappingSync } from './mapping-read.ts';

export async function readImportMapping(
  path: string,
  ceiling: LocatorVersionCeiling,
): Promise<BrainLocator | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Project mapping is unsafe');
    return parseBrainLocator(JSON.parse(await readFile(path, 'utf8')), ceiling);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export interface ImportMappingWrite {
  readonly replace: boolean;
  readonly ceiling: LocatorVersionCeiling;
  readonly adopt?: (onDisk: BrainLocator) => Promise<boolean>;
}

export async function writeImportMapping(
  path: string,
  locator: BrainLocator,
  write: ImportMappingWrite,
): Promise<BrainLocator> {
  const mapping = parseBrainLocator(locator, write.ceiling);
  await tracedMkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.import-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, JSON.stringify(mapping), {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  try {
    try {
      await tracedRename(temporary, path, async () => {
        publishFile(temporary, path, write.replace);
      });
    } catch (error) {
      const onDisk = write.adopt ? await readImportMapping(path, write.ceiling) : null;
      if (onDisk && (await write.adopt?.(onDisk))) return onDisk;
      throw error;
    }
  } finally {
    await tracedRm(temporary, { force: true });
  }
  return mapping;
}

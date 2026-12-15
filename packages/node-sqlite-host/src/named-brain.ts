import { type Dirent, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  loadPrincipal,
  serverLockClaimed,
  tracedMkdir,
  tracedRmSync,
} from '@inkeep/openknowledge-server';
import {
  applyLocalBrainMigrations,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';

import { writeJsonAtomically } from './json-file.ts';
import {
  BRAIN_DATABASE_FILE,
  BRAIN_METADATA_FILE,
  type BrainMetadata,
  brainDirectory,
  type NamedBrain,
  type NamedBrainOptions,
  namedBrainsRoot,
} from './named-brain-metadata.ts';

export type {
  NamedBrain,
  NamedBrainConversion,
  NamedBrainConversionTarget,
  NamedBrainOptions,
  OpenNamedBrainOptions,
} from './named-brain-metadata.ts';
export {
  NamedBrainConvertedError,
  NamedBrainInvalidError,
  NamedBrainNotFoundError,
  readNamedBrainConversion,
  readNamedBrainMetadata as openNamedBrain,
} from './named-brain-metadata.ts';

const ALIAS_CLAIMS_DIRECTORY = '.aliases';

export class NamedBrainExistsError extends Error {
  constructor(name: string) {
    super(`SQLite brain '${name}' already exists.`);
  }
}

export async function createNamedBrain(
  name: string,
  options: NamedBrainOptions = {},
): Promise<NamedBrain> {
  const directory = brainDirectory(name, options);
  await tracedMkdir(dirname(directory), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(directory)),
  });
  try {
    await tracedMkdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new NamedBrainExistsError(name);
    throw error;
  }
  if (existsSync(join(dirname(directory), ALIAS_CLAIMS_DIRECTORY, name))) {
    tracedRmSync(directory, { recursive: true, force: true });
    throw new NamedBrainExistsError(name);
  }

  try {
    const metadata: BrainMetadata = { version: 1, name, projectId: generateResourceId('brain') };
    const principal = await loadPrincipal(directory, directory);
    const databasePath = join(directory, BRAIN_DATABASE_FILE);
    const db = openNodeSqliteDb(databasePath);
    try {
      await applyLocalBrainMigrations(db);
    } finally {
      db.close();
    }
    await writeJsonAtomically(join(directory, BRAIN_METADATA_FILE), metadata);
    return {
      name,
      brainId: metadata.projectId,
      directory,
      databasePath,
      principal,
      lockDir: directory,
    };
  } catch (error) {
    try {
      tracedRmSync(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Failed to create SQLite brain '${name}' and remove its incomplete directory.`,
      );
    }
    throw error;
  }
}

export function runningNamedBrainDirs(options: NamedBrainOptions = {}): string[] {
  const root = namedBrainsRoot(options);
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name))
    .filter(serverLockClaimed);
}

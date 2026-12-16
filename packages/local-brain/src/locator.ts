import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  brainLocatorFileName,
  brainLocatorFileNames,
  LOCAL_DIR,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core';
import {
  brainStateRoot,
  folderOfBrainState,
  recordBrainStateFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import {
  refusesNoReplacePublication,
  UnsupportedBrainFilesystemError as UnsupportedProjectFilesystemError,
} from '@inkeep/openknowledge-daemon';
import {
  createNewFile,
  publishFile,
  syncFileAndParents,
} from '@inkeep/openknowledge-native-config';
import {
  getLogger,
  tracedFlush,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import { assertRootIdentity, type RootIdentity } from './inventory.ts';
import {
  type BrainLocator,
  earlierLocatorDirectory,
  locatorFileNameIn,
  locatorWithConversion,
  parseBrainLocator,
  refuseUnreadable,
  renamedLocatorName,
  UnsafeBrainMetadataError,
} from './locator-read.ts';

export {
  type BrainConversionState,
  type BrainLocator,
  type BrainLocatorConversion,
  brainLocatorPath,
  isBrainGeneration,
  isBrainId,
  isMissingPathError,
  locatorWithConversion,
  NewerBrainLocatorError,
  parseBrainLocator,
  readBrainLocatorSync,
  UnreadableBrainMetadataError,
  UnrecognisedBrainIdError,
  UnsafeBrainMetadataError,
} from './locator-read.ts';

export async function safeMetadataDirectory(
  base: string,
  segments: readonly string[],
  create: true,
): Promise<string>;
export async function safeMetadataDirectory(
  base: string,
  segments: readonly string[],
  create: boolean,
): Promise<string | null>;
export async function safeMetadataDirectory(
  base: string,
  segments: readonly string[],
  create: boolean,
): Promise<string | null> {
  const root = brainStateRoot(base);
  if (create && root !== base) await tracedMkdir(root, { recursive: true, mode: 0o700 });
  return safeDirectoryUnder(root, segments, create);
}

export async function safeDirectoryUnder(
  root: string,
  segments: readonly string[],
  create: boolean,
): Promise<string | null> {
  let directory = root;
  for (const segment of segments) {
    directory = join(directory, segment);
    try {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new UnsafeBrainMetadataError(directory);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        refuseUnreadable(dirname(directory), error);
        throw error;
      }
      if (!create) return null;
      await tracedMkdir(directory, { mode: 0o700 });
    }
  }
  return directory;
}

export async function ensureBrainLocalDir(folder: string): Promise<void> {
  await safeMetadataDirectory(folder, [OPENKNOWLEDGE_DIR, LOCAL_DIR], true);
  const stateRoot = brainStateRoot(folder);
  if (stateRoot !== folder && folderOfBrainState(stateRoot) === stateRoot)
    recordBrainStateFolder(folder);
}

async function metadataDirectory(root: RootIdentity, create: boolean): Promise<string | null> {
  await assertRootIdentity(root);
  const directory = await safeMetadataDirectory(
    root.metadataRoot ?? root.path,
    [OPENKNOWLEDGE_DIR, LOCAL_DIR],
    create,
  );
  if (directory === null) return null;
  await assertRootIdentity(root);
  return directory;
}

interface LocatorFile {
  readonly path: string;
  readonly locator: BrainLocator;
}

async function readLocatorFile(
  root: RootIdentity,
  ceiling: LocatorVersionCeiling,
): Promise<LocatorFile | null> {
  const directory = await metadataDirectory(root, false);
  const current = directory === null ? null : await readLocatorFileIn(directory, ceiling);
  if (current !== null) return current;
  return readEarlierLocatorFile(root, ceiling);
}

async function readEarlierLocatorFile(
  root: RootIdentity,
  ceiling: LocatorVersionCeiling,
): Promise<LocatorFile | null> {
  const directory = earlierLocatorDirectory(root.metadataRoot ?? root.path);
  if (directory === null) return null;
  const earlier = await readLocatorFileIn(directory, ceiling);
  return earlier && { ...earlier, locator: locatorWithConversion(earlier.locator, null) };
}

async function readLocatorFileIn(
  directory: string,
  ceiling: LocatorVersionCeiling,
): Promise<LocatorFile | null> {
  let path = directory;
  let reading = false;
  const read = async (file: string): Promise<LocatorFile> => {
    path = join(directory, file);
    reading = false;
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Project locator is unsafe');
    reading = true;
    return {
      path,
      locator: parseBrainLocator(JSON.parse(await readFile(path, 'utf8')), ceiling),
    };
  };
  try {
    const name = locatorFileNameIn(directory);
    if (name === null) return null;
    try {
      return await read(name);
    } catch (error) {
      const renamed = renamedLocatorName(directory, name, error);
      if (renamed === null) throw error;
      return await read(renamed);
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    refuseUnreadable(reading ? path : directory, error);
    throw error;
  }
}

export async function readBrainLocator(
  root: RootIdentity,
  ceiling: LocatorVersionCeiling,
): Promise<BrainLocator | null> {
  return (await readLocatorFile(root, ceiling))?.locator ?? null;
}

export async function adoptEarlierBrainLocator(
  root: RootIdentity,
  ceiling: LocatorVersionCeiling,
): Promise<void> {
  try {
    const earlier = await readEarlierLocatorFile(root, ceiling);
    if (!earlier) return;
    const directory = await metadataDirectory(root, true);
    if (!directory) return;
    const current = await readLocatorFileIn(directory, ceiling);
    if (current && !isSameBrain(current.locator, earlier.locator)) {
      await setLocatorAside(earlier);
      return;
    }
    if (!current)
      await publishNewMetadataFile(
        root,
        directory,
        join(directory, brainLocatorFileName()),
        `${JSON.stringify(earlier.locator)}\n`,
      );
    await tracedRm(earlier.path, { force: true });
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'earlier-locator-kept', folder: root.path },
      "The brain file an earlier release left in the brain's folder could not be moved, so it stays there",
    );
  }
}

export async function adoptBrainLocatorName(root: RootIdentity): Promise<void> {
  const directory = await metadataDirectory(root, false);
  const [name, earlier] = brainLocatorFileNames();
  if (!directory || locatorFileNameIn(directory) !== earlier) return;
  const from = join(directory, earlier);
  const to = join(directory, name);
  await assertRootIdentity(root);
  try {
    const stat = await lstat(from);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    await tracedRename(from, to, async () => {
      createNewFile(from, to);
    });
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'locator-name-kept', directory },
      'The brain file could not be renamed to its brain name, so it keeps its earlier name',
    );
  }
}

export async function retireBrainLocator(
  root: RootIdentity,
  locator: BrainLocator,
  ceiling: LocatorVersionCeiling,
): Promise<void> {
  const current = await readLocatorFile(root, ceiling);
  if (!current || !isSameBrain(current.locator, locator))
    throw new Error('Project locator changed while retiring it');
  await setLocatorAside(current);
}

type BrainIdentity = Pick<BrainLocator, 'projectId' | 'generation'>;

function isSameBrain(a: BrainIdentity, b: BrainIdentity): boolean {
  return a.projectId === b.projectId && a.generation === b.generation;
}

async function setLocatorAside({ path, locator }: LocatorFile): Promise<void> {
  await tracedRename(
    path,
    path.replace(/\.json$/, `.orphaned-${locator.projectId}.json`),
    async (from, to) => {
      publishFile(from, to, true);
    },
  );
}

export async function publishBrainLocator(
  root: RootIdentity,
  locator: BrainLocator,
  ceiling: LocatorVersionCeiling,
): Promise<void> {
  parseBrainLocator(locator, ceiling);
  const existing = await readLocatorFile(root, ceiling);
  if (existing) {
    if (!isSameBrain(existing.locator, locator)) {
      throw new Error('A different project already owns this locator');
    }
    await tracedFlush(existing.path, async () => {
      syncFileAndParents(existing.path);
    });
    return;
  }
  const directory = await metadataDirectory(root, true);
  if (!directory) throw new Error('Project metadata directory is unavailable');
  await publishNewMetadataFile(
    root,
    directory,
    join(directory, brainLocatorFileName()),
    `${JSON.stringify(locator)}\n`,
  );
}

export async function probeBrainLocatorPublication(root: RootIdentity): Promise<void> {
  const directory = await metadataDirectory(root, true);
  if (!directory) throw new Error('Project metadata directory is unavailable');
  const probe = join(directory, `.project-${randomUUID()}.probe.tmp`);
  try {
    await publishNewMetadataFile(root, directory, probe, '');
  } finally {
    await tracedRm(probe, { force: true });
  }
}

async function publishNewMetadataFile(
  root: RootIdentity,
  directory: string,
  target: string,
  content: string,
): Promise<void> {
  const temporary = join(directory, `.project-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
  try {
    await assertRootIdentity(root);
    await tracedRename(temporary, target, async () => {
      try {
        publishFile(temporary, target, false);
      } catch (error) {
        if (!refusesNoReplacePublication(error)) throw error;
        throw new UnsupportedProjectFilesystemError(root.path, directory, error);
      }
    });
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

export async function replaceBrainLocator(
  root: RootIdentity,
  locator: BrainLocator,
  ceiling: LocatorVersionCeiling,
  expected: BrainIdentity = locator,
): Promise<void> {
  parseBrainLocator(locator, ceiling);
  const existing = await readLocatorFile(root, ceiling);
  if (!existing || !isSameBrain(existing.locator, expected))
    throw new Error('Project locator changed while rewriting it');
  const target = existing.path;
  const temporary = join(dirname(target), `.project-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, `${JSON.stringify(locator)}\n`, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  try {
    await assertRootIdentity(root);
    await tracedRename(temporary, target, async () => {
      publishFile(temporary, target, true);
    });
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

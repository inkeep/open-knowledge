import { randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveDesktopProductName } from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import {
  assertCompatibleStateManifest,
  PROTOCOL_VERSION,
  RUNTIME_VERSION,
  StateManifestError,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { outsideTempDir } from '../../../test-support/temp-dir.test-helper.ts';
import { ConvergedBrainUnreadableError } from './converge.ts';
import { markBrainConverting } from './conversion.ts';
import { identifyRoot } from './inventory.ts';
import { brainLocatorPath, NewerBrainLocatorError, readBrainLocator } from './locator.ts';
import { importMappingPath, readImportMapping } from './mapping.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';
import { brainDatabasePath } from './state-root.ts';

let sandbox: string;
let folder: string;
let stateRoot: string;
let lockDir: string;
const opened: OpenLocalBrain[] = [];

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-converge-')));
  await writeFile(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(sandbox, 'notes');
  stateRoot = join(sandbox, 'state');
  lockDir = brainLockDir(folder);
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), '# Note\n');
});

afterEach(async () => {
  for (const brain of opened.splice(0)) brain.close();
  await rm(sandbox, { recursive: true, force: true });
});

async function openConverged(options: { allowConverting?: boolean } = {}) {
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    converge: { projectDir: folder },
    ...options,
  });
  opened.push(brain);
  return brain;
}

async function openOrdinary(root = stateRoot) {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot: root });
  opened.push(brain);
  return brain;
}

function closeAll(): void {
  for (const brain of opened.splice(0)) brain.close();
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function mappingPath(root = stateRoot): Promise<string> {
  return importMappingPath(root, await identifyRoot(folder));
}

const manifestPath = () => join(lockDir, 'state.json');
const channel = resolveDesktopProductName();

describe('a converged open', () => {
  test('marks a fresh folder with a format 3 mapping and locator, then a version 2 manifest naming the brain', async () => {
    const brain = await openConverged();
    const identity = { projectId: brain.projectId, generation: brain.generation };

    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(manifestPath())).toEqual({
      stateSchemaVersion: 2,
      createdAt: expect.any(String),
      createdBy: { runtimeVersion: RUNTIME_VERSION, protocolVersion: PROTOCOL_VERSION },
      convergedProjects: { [channel]: identity },
    });

    const manifest = await readFile(manifestPath(), 'utf8');
    const mapping = await readFile(await mappingPath(), 'utf8');
    closeAll();
    expect((await openConverged()).projectId).toBe(brain.projectId);
    expect(await readFile(manifestPath(), 'utf8')).toBe(manifest);
    expect(await readFile(await mappingPath(), 'utf8')).toBe(mapping);
  });

  test('the manifest cannot restore the previous brain over a replacement folder', async () => {
    const original = await openConverged();
    closeAll();
    await rename(folder, join(sandbox, 'previous'));
    await mkdir(folder);
    await writeFile(join(folder, 'other.md'), 'Other');

    const replacement = await openConverged();
    expect(replacement.projectId).not.toBe(original.projectId);
    closeAll();
    expect((await openConverged()).projectId).toBe(replacement.projectId);
    expect(await readdir(folder)).toEqual(['other.md']);
  });

  test('converges a folder an ordinary open imported, keeping its brain and the earlier manifest', async () => {
    const ordinary = await openOrdinary();
    const identity = { projectId: ordinary.projectId, generation: ordinary.generation };
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 1, ...identity });
    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 1, ...identity });
    const earlier = assertCompatibleStateManifest({
      lockDir,
      shadowRepoDir: join(sandbox, 'no-shadow'),
      now: () => new Date(0),
    });
    closeAll();

    const converged = await openConverged();

    expect(converged.projectId).toBe(ordinary.projectId);
    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(manifestPath())).toEqual({
      stateSchemaVersion: 2,
      createdAt: new Date(0).toISOString(),
      createdBy: earlier.createdBy,
      lastWriteBy: {
        runtimeVersion: RUNTIME_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        at: expect.any(String),
      },
      convergedProjects: { [channel]: identity },
    });
  });

  test('completes a crash between the mapping and the locator writes on the next open', async () => {
    const ordinary = await openOrdinary();
    const identity = { projectId: ordinary.projectId, generation: ordinary.generation };
    closeAll();
    await writeFile(await mappingPath(), JSON.stringify({ formatVersion: 3, ...identity }));
    await expect(readFile(manifestPath())).rejects.toThrow();

    await openConverged();

    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(manifestPath())).toMatchObject({
      stateSchemaVersion: 2,
      convergedProjects: { [channel]: identity },
    });
  });

  test('an ordinary open that finishes an interrupted converged import publishes a format 3 locator', async () => {
    await expect(
      openLocalBrain({
        projectDir: folder,
        folder,
        stateRoot,
        converge: { projectDir: folder },
        onImportProgress: () => {
          throw new Error('interrupted');
        },
      }),
    ).rejects.toThrow('interrupted');
    const mapping = await readJson(await mappingPath());
    expect(mapping).toMatchObject({ formatVersion: 3 });
    await expect(readFile(brainLocatorPath(folder))).rejects.toThrow();

    const brain = await openOrdinary();

    expect(await readJson(brainLocatorPath(folder))).toEqual({
      formatVersion: 3,
      projectId: brain.projectId,
      generation: brain.generation,
    });
    expect(mapping).toEqual({
      formatVersion: 3,
      projectId: brain.projectId,
      generation: brain.generation,
    });
  });

  test('keeps every other channel entry exactly as written', async () => {
    const other = { projectId: randomUUID(), generation: randomUUID(), restoredAt: 'kept' };
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      manifestPath(),
      JSON.stringify({
        stateSchemaVersion: 2,
        createdAt: new Date(0).toISOString(),
        createdBy: { runtimeVersion: '0.0.1' },
        convergedProjects: { 'other-channel': other, broken: { projectId: 'nope' } },
      }),
    );

    const brain = await openConverged();

    expect(await readJson(manifestPath())).toEqual(
      expect.objectContaining({
        convergedProjects: {
          'other-channel': other,
          broken: { projectId: 'nope' },
          [channel]: { projectId: brain.projectId, generation: brain.generation },
        },
      }),
    );
  });

  test('a format 3 folder mid Cloud conversion stays format 3 and keeps its conversion', async () => {
    const ordinary = await openOrdinary();
    closeAll();
    await markBrainConverting(folder, {
      stateRoot,
      projectUrl: 'https://openknowledge.ai/p/acme/notes',
      cloudProjectId: 'cloud-1',
      attemptId: 'attempt-1',
    });
    const converting = (await readJson(brainLocatorPath(folder))) as { conversion: unknown };

    await openConverged({ allowConverting: true });
    closeAll();
    await openConverged({ allowConverting: true });

    expect(await readJson(brainLocatorPath(folder))).toEqual({
      formatVersion: 3,
      projectId: ordinary.projectId,
      generation: ordinary.generation,
      conversion: converting.conversion,
    });
  });
});

describe('an ordinary open inside a sandbox never lowers a converged folder', () => {
  async function databaseDirectory(brainId: string): Promise<string> {
    return join(stateRoot, 'brains', brainId);
  }

  test('reimporting a missing database keeps the locator and mapping at format 3', async () => {
    const converged = await openConverged();
    closeAll();
    await rm(await databaseDirectory(converged.projectId), { recursive: true, force: true });

    const reimported = await openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot,
      reimportMissingDatabase: true,
    });
    opened.push(reimported);

    expect(reimported.projectId).not.toBe(converged.projectId);
    const identity = { projectId: reimported.projectId, generation: reimported.generation };
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 3, ...identity });
  });

  test('a format 3 locator whose database and mapping are gone is reimported at format 3', async () => {
    const converged = await openConverged();
    closeAll();
    await rm(await mappingPath());
    await rm(await databaseDirectory(converged.projectId), { recursive: true, force: true });

    const reimported = await openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot,
      reimportMissingDatabase: true,
    });
    opened.push(reimported);

    const identity = { projectId: reimported.projectId, generation: reimported.generation };
    expect(reimported.projectId).not.toBe(converged.projectId);
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 3, ...identity });
  });

  test('a format 3 mapping whose database and locator are gone is replaced at format 3', async () => {
    const converged = await openConverged();
    closeAll();
    await rm(brainLocatorPath(folder));
    await rm(await databaseDirectory(converged.projectId), { recursive: true, force: true });

    const reopened = await openOrdinary();

    const identity = { projectId: reopened.projectId, generation: reopened.generation };
    expect(reopened.projectId).not.toBe(converged.projectId);
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 3, ...identity });
  });
});

describe('an ordinary open whose mapping write fails', () => {
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports the failure instead of adopting a stale mapping',
    async () => {
      const path = await mappingPath();
      const imports = join(stateRoot, 'imports');
      await mkdir(imports, { recursive: true });
      await writeFile(
        path,
        JSON.stringify({ formatVersion: 1, projectId: randomUUID(), generation: randomUUID() }),
      );
      await chmod(imports, 0o500);
      try {
        await expect(openOrdinary()).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await chmod(imports, 0o700);
      }
    },
  );
});

describe('after convergence a reader whose locator ceiling is 2', () => {
  test('refuses the format 3 locator, and the format 3 mapping once the locator is deleted', async () => {
    await openConverged();
    closeAll();
    const root = await identifyRoot(folder);
    const mapping = await readFile(await mappingPath(stateRoot), 'utf8');
    expect(JSON.parse(mapping)).toMatchObject({ formatVersion: 3 });

    await expect(readBrainLocator(root, 2)).rejects.toBeInstanceOf(NewerBrainLocatorError);

    await rm(brainLocatorPath(folder));
    await expect(readImportMapping(await mappingPath(stateRoot), 2)).rejects.toBeInstanceOf(
      NewerBrainLocatorError,
    );
    expect(await readFile(await mappingPath(stateRoot), 'utf8')).toBe(mapping);
  });
});

describe('a converged open refuses', () => {
  test.each([
    [
      'a newer manifest',
      JSON.stringify({
        stateSchemaVersion: 3,
        createdAt: 'x',
        createdBy: { runtimeVersion: '9.0.0' },
      }),
    ],
    ['a corrupt manifest', '{ not json'],
  ])('%s, before writing anything', async (_label, contents) => {
    await mkdir(lockDir, { recursive: true });
    await writeFile(manifestPath(), contents);

    await expect(openConverged()).rejects.toBeInstanceOf(StateManifestError);

    expect(await readFile(manifestPath(), 'utf8')).toBe(contents);
    await expect(readdir(stateRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(brainLocatorPath(folder))).rejects.toThrow();
  });

  test('a newer manifest on an imported folder, leaving its mapping and locator at format 1', async () => {
    const ordinary = await openOrdinary();
    const identity = { projectId: ordinary.projectId, generation: ordinary.generation };
    closeAll();
    const newer = JSON.stringify({
      stateSchemaVersion: 3,
      createdAt: 'x',
      createdBy: { runtimeVersion: '9.0.0' },
    });
    await writeFile(manifestPath(), newer);

    await expect(openConverged()).rejects.toBeInstanceOf(StateManifestError);

    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 1, ...identity });
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 1, ...identity });
    expect(await readFile(manifestPath(), 'utf8')).toBe(newer);
  });
});

test('the Node server refuses the version 2 manifest a converged open writes', async () => {
  await openConverged();
  closeAll();
  let refusal: unknown;
  try {
    assertCompatibleStateManifest({ lockDir, shadowRepoDir: join(sandbox, 'no-shadow') });
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(StateManifestError);
  expect(refusal).toMatchObject({ kind: 'incompatible' });
});

describe('a converged open after an older build opened the folder', () => {
  async function forgetPointers(): Promise<void> {
    await rm(brainLocatorPath(folder));
    await rm(await mappingPath());
  }

  async function olderBuildImport(): Promise<OpenLocalBrain> {
    const brain = await openOrdinary();
    closeAll();
    return brain;
  }

  test("restores this channel's recorded brain, keeps the older build's database untouched and keeps reporting where it was set aside", async () => {
    const converged = await openConverged();
    const identity = { projectId: converged.projectId, generation: converged.generation };
    closeAll();
    await forgetPointers();
    const older = await olderBuildImport();
    expect(older.projectId).not.toBe(converged.projectId);
    expect(await readJson(brainLocatorPath(folder))).toMatchObject({ formatVersion: 1 });
    const strayPath = brainDatabasePath(stateRoot, older.projectId);
    const strayBytes = await readFile(strayPath);

    const restored = await openConverged();

    expect(restored.projectId).toBe(converged.projectId);
    expect(restored.setAsideDatabase).toBe(strayPath);
    expect(restored.setAsideOnThisOpen).toBe(true);
    expect(restored.earlierBrainDatabases).toBeUndefined();
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(await mappingPath())).toEqual({ formatVersion: 3, ...identity });
    expect(await readJson(manifestPath())).toMatchObject({
      stateSchemaVersion: 2,
      convergedProjects: { [channel]: identity },
    });
    closeAll();
    expect(await readFile(strayPath)).toEqual(strayBytes);

    const reopened = await openConverged();
    expect(reopened.projectId).toBe(converged.projectId);
    expect(reopened.setAsideDatabase).toBe(strayPath);
    expect(reopened.setAsideOnThisOpen).toBeUndefined();
  });

  test('keeps reporting the first set-aside database after a second restore sets another aside', async () => {
    await openConverged();
    closeAll();
    await forgetPointers();
    const first = await olderBuildImport();
    await openConverged();
    closeAll();
    await forgetPointers();
    const second = await olderBuildImport();
    const firstPath = brainDatabasePath(stateRoot, first.projectId);
    const secondPath = brainDatabasePath(stateRoot, second.projectId);

    const restored = await openConverged();

    expect(restored.setAsideDatabase).toBe(secondPath);
    expect(restored.earlierBrainDatabases).toEqual([firstPath]);
    closeAll();
    const reopened = await openConverged();
    expect(reopened.setAsideDatabase).toBe(secondPath);
    expect(reopened.earlierBrainDatabases).toEqual([firstPath]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'still opens, and keeps reporting the set-aside database, when its folder cannot be read',
    async () => {
      await openConverged();
      closeAll();
      await forgetPointers();
      const older = await olderBuildImport();
      await openConverged();
      closeAll();
      const strayDirectory = join(stateRoot, 'brains', older.projectId);
      await chmod(strayDirectory, 0o000);
      try {
        const reopened = await openConverged();

        expect(reopened.setAsideDatabase).toBe(brainDatabasePath(stateRoot, older.projectId));
      } finally {
        await chmod(strayDirectory, 0o700);
      }
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    "restores the recorded project and reports the older build's database when the open that sets it aside cannot read its folder",
    async () => {
      const converged = await openConverged();
      closeAll();
      await forgetPointers();
      const older = await olderBuildImport();
      const strayDirectory = join(stateRoot, 'brains', older.projectId);
      await chmod(strayDirectory, 0o000);
      try {
        const restored = await openConverged();

        expect(restored.projectId).toBe(converged.projectId);
        expect(restored.setAsideDatabase).toBe(brainDatabasePath(stateRoot, older.projectId));
        expect(restored.setAsideOnThisOpen).toBe(true);
      } finally {
        await chmod(strayDirectory, 0o700);
      }
    },
  );

  test('stops reporting the set-aside database once it is deleted', async () => {
    const converged = await openConverged();
    closeAll();
    await forgetPointers();
    const older = await olderBuildImport();
    const strayPath = brainDatabasePath(stateRoot, older.projectId);
    expect((await openConverged()).setAsideDatabase).toBe(strayPath);
    closeAll();
    await rm(join(stateRoot, 'brains', older.projectId), { recursive: true, force: true });

    const reopened = await openConverged();

    expect(reopened.projectId).toBe(converged.projectId);
    expect(reopened.setAsideDatabase).toBeUndefined();
  });

  test('refuses, naming the database, when the recorded database cannot be read, and keeps the record', async () => {
    const converged = await openConverged();
    const identity = { projectId: converged.projectId, generation: converged.generation };
    closeAll();
    await forgetPointers();
    await olderBuildImport();
    const databasePath = brainDatabasePath(stateRoot, converged.projectId);
    await writeFile(databasePath, 'this is not a SQLite database');

    const refusal = await openConverged().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConvergedBrainUnreadableError);
    expect(refusal).toMatchObject({ databasePath, reason: 'unreadable' });
    expect(String(refusal)).toContain(databasePath);
    expect(String(refusal)).toContain('Do not delete the database');
    expect(outsideTempDir(String(refusal))).not.toContain('(unreadable)');
    expect(outsideTempDir(String(refusal))).not.toContain('Until then');

    expect(await readJson(manifestPath())).toMatchObject({
      convergedProjects: { [channel]: identity },
    });
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses, naming the database, when the folder holding the recorded database cannot be searched',
    async () => {
      const converged = await openConverged();
      closeAll();
      await forgetPointers();
      await olderBuildImport();
      const databasePath = brainDatabasePath(stateRoot, converged.projectId);
      await chmod(dirname(databasePath), 0o000);
      try {
        const refusal = await openConverged().catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(ConvergedBrainUnreadableError);
        expect(refusal).toMatchObject({ databasePath, reason: 'unreadable' });
        expect(String(refusal)).toContain('EACCES');
        expect(String(refusal)).toContain('Do not delete the database');
      } finally {
        await chmod(dirname(databasePath), 0o700);
      }
    },
  );

  test('tells the user to update, not to repair the file, when the recorded database is from a newer version', () => {
    const databasePath = brainDatabasePath(stateRoot, randomUUID());

    const refusal = new ConvergedBrainUnreadableError(
      folder,
      databasePath,
      'newer-schema',
      'Its schema version 9 is newer than this build supports',
    );

    expect(refusal.message).toContain(databasePath);
    expect(refusal.message).toContain(
      'supports. Update OpenKnowledge, then open the folder again.',
    );
    expect(refusal.message).toContain('Do not delete the database');
    expect(outsideTempDir(refusal.message)).not.toContain('Make sure that file exists');
  });

  test('finishes a restore interrupted between the mapping and the locator', async () => {
    const converged = await openConverged();
    const identity = { projectId: converged.projectId, generation: converged.generation };
    closeAll();
    await forgetPointers();
    const older = await olderBuildImport();
    await writeFile(await mappingPath(), JSON.stringify({ formatVersion: 3, ...identity }));

    const restored = await openConverged();

    expect(restored.projectId).toBe(converged.projectId);
    expect(restored.setAsideDatabase).toBe(brainDatabasePath(stateRoot, older.projectId));
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
  });

  test('republishes a deleted locator from the record without a notice', async () => {
    const converged = await openConverged();
    const identity = { projectId: converged.projectId, generation: converged.generation };
    closeAll();
    await rm(brainLocatorPath(folder));

    const reopened = await openConverged();

    expect(reopened.projectId).toBe(converged.projectId);
    expect(reopened.setAsideDatabase).toBeUndefined();
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
  });

  test("leaves an entry recorded only for another channel alone and adopts the folder's brain", async () => {
    const converged = await openConverged();
    const identity = { projectId: converged.projectId, generation: converged.generation };
    closeAll();
    const manifest = (await readJson(manifestPath())) as Record<string, unknown>;
    await writeFile(
      manifestPath(),
      JSON.stringify({ ...manifest, convergedProjects: { 'other-channel': identity } }),
    );
    await forgetPointers();
    const older = await olderBuildImport();

    const adopted = await openConverged();

    expect(adopted.projectId).toBe(older.projectId);
    expect(adopted.setAsideDatabase).toBeUndefined();
    expect(await readJson(brainLocatorPath(folder))).toEqual({
      formatVersion: 3,
      projectId: older.projectId,
      generation: older.generation,
    });
    expect(await readJson(manifestPath())).toMatchObject({
      convergedProjects: {
        'other-channel': identity,
        [channel]: { projectId: older.projectId, generation: older.generation },
      },
    });
  });

  test("adopts the folder's brain when the recorded brain's database is gone", async () => {
    const converged = await openConverged();
    closeAll();
    await forgetPointers();
    const older = await olderBuildImport();
    await rm(join(stateRoot, 'brains', converged.projectId), { recursive: true, force: true });

    const adopted = await openConverged();

    expect(adopted.projectId).toBe(older.projectId);
    expect(adopted.setAsideDatabase).toBeUndefined();
    expect(adopted.earlierBrainDatabases).toBeUndefined();
    expect(await readJson(manifestPath())).toMatchObject({
      convergedProjects: {
        [channel]: { projectId: older.projectId, generation: older.generation },
      },
    });
  });

  test('with the manifest deleted too, adopts the new brain and keeps reporting the earlier database bound to the folder until it is deleted', async () => {
    const converged = await openConverged();
    closeAll();
    const earlierPath = brainDatabasePath(stateRoot, converged.projectId);
    const earlierBytes = await readFile(earlierPath);
    await forgetPointers();
    await rm(manifestPath());
    const older = await olderBuildImport();

    const adopted = await openConverged();

    expect(adopted.projectId).toBe(older.projectId);
    expect(adopted.setAsideDatabase).toBeUndefined();
    expect(adopted.earlierBrainDatabases).toEqual([earlierPath]);
    expect(adopted.earlierBrainsOnThisOpen).toBe(true);
    closeAll();
    expect(await readFile(earlierPath)).toEqual(earlierBytes);

    const reopened = await openConverged();
    expect(reopened.earlierBrainDatabases).toEqual([earlierPath]);
    expect(reopened.earlierBrainsOnThisOpen).toBeUndefined();
    closeAll();
    await rm(join(stateRoot, 'brains', converged.projectId), { recursive: true, force: true });

    expect((await openConverged()).earlierBrainDatabases).toBeUndefined();
  });

  test('reports no earlier brain for a folder opened for the first time', async () => {
    const brain = await openConverged();
    expect(brain.earlierBrainDatabases).toBeUndefined();
    expect(brain.setAsideDatabase).toBeUndefined();
  });

  test('does not report a database bound to another folder', async () => {
    const otherFolder = join(sandbox, 'other');
    await mkdir(otherFolder);
    await writeFile(join(otherFolder, 'other.md'), '# Other\n');
    opened.push(await openLocalBrain({ projectDir: otherFolder, folder: otherFolder, stateRoot }));
    closeAll();

    const brain = await openConverged();

    expect(brain.earlierBrainDatabases).toBeUndefined();
  });

  test('does not restore a recorded brain whose database is bound to another folder', async () => {
    const converged = await openConverged();
    const identity = { projectId: converged.projectId, generation: converged.generation };
    closeAll();
    const copy = join(sandbox, 'copy');
    await cp(folder, copy, { recursive: true });
    const copyLockDir = brainLockDir(copy);
    await cp(lockDir, copyLockDir, { recursive: true });
    await rm(brainLocatorPath(copy));
    const older = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot });
    opened.push(older);
    closeAll();

    const reopened = await openLocalBrain({
      projectDir: copy,
      folder: copy,
      stateRoot,
      converge: { projectDir: copy },
    });
    opened.push(reopened);

    expect(reopened.projectId).toBe(older.projectId);
    expect(reopened.setAsideDatabase).toBeUndefined();
    expect(await readJson(join(copyLockDir, 'state.json'))).toMatchObject({
      convergedProjects: {
        [channel]: { projectId: older.projectId, generation: older.generation },
      },
    });
    expect(await readJson(brainLocatorPath(folder))).toEqual({ formatVersion: 3, ...identity });
  });
});

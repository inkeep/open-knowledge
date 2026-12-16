import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { recordImportedBrain } from './brain-metadata.ts';
import {
  BrainConvertedError,
  clearBrainConversion,
  markBrainConverted,
  markBrainConverting,
  readBrainConversion,
} from './conversion.ts';
import { discoverLocalBrains } from './discovery.ts';
import { identifyRoot } from './inventory.ts';
import { brainLocatorPath, NewerBrainLocatorError, readBrainLocator } from './locator.ts';
import { openLocalBrain } from './open.ts';

const target = {
  projectUrl: 'https://openknowledge.ai/p/acme/handbook',
  cloudProjectId: 'cloud-project-1',
  attemptId: 'attempt-1',
};

let base: string;
let folder: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-conversion-')));
  folder = join(base, 'handbook');
  stateRoot = join(base, 'state');
  await mkdir(folder);
  await mkdir(stateRoot);
  await writeFile(join(folder, 'note.md'), '# Note\n');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function importFolder(): Promise<string> {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  const brainId = brain.projectId;
  brain.close();
  return brainId;
}

async function bindingState(brainId: string): Promise<string | undefined> {
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    allowConverting: true,
  });
  try {
    return (
      await brain.db.query<{ state: string }>(
        'SELECT state FROM local_projection_bindings WHERE binding_id = ?',
        [brainId],
      )
    ).rows[0]?.state;
  } finally {
    brain.close();
  }
}

test('a converting folder refuses ordinary opens but admits the coordinator snapshot', async () => {
  const brainId = await importFolder();
  const record = await markBrainConverting(folder, { ...target, stateRoot });

  const recordPath = join(
    stateRoot,
    'converted',
    `${createHash('sha256').update(folder).digest('hex')}.json`,
  );
  expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual({
    version: 1,
    state: 'converting',
    ...target,
    at: record.at,
    root: folder,
    device: expect.any(String),
    inode: expect.any(String),
    localProjectId: brainId,
  });
  const locator = JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8'));
  expect(locator).toMatchObject({
    formatVersion: 2,
    projectId: brainId,
    conversion: { state: 'converting', ...target },
  });
  expect((await readBrainLocator(await identifyRoot(folder), 2))?.conversion?.state).toBe(
    'converting',
  );

  const refused = await openLocalBrain({ projectDir: folder, folder, stateRoot }).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(BrainConvertedError);
  expect(refused).toMatchObject({ code: 'brain-converted', conversion: target });

  expect(await bindingState(brainId)).toBe('active');
});

test('a converted folder pauses its binding, is listed as converted, and the way back restores it', async () => {
  const brainId = await importFolder();
  await recordImportedBrain({
    projectsRoot: join(stateRoot, 'brains'),
    projectId: brainId,
    contentRoot: folder,
  });
  await markBrainConverting(folder, { ...target, stateRoot });
  await markBrainConverted(folder, { ...target, stateRoot });
  const summaryPath = join(stateRoot, 'brains', brainId, 'summary.json');
  expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toMatchObject({
    brainId: brainId,
    state: 'paused',
  });

  await expect(
    openLocalBrain({ projectDir: folder, folder, stateRoot, allowConverting: true }),
  ).rejects.toBeInstanceOf(BrainConvertedError);
  expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
    state: 'converted',
    projectUrl: target.projectUrl,
    localProjectId: brainId,
    source: 'record',
  });
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({
      kind: 'unavailable',
      reason: 'converted',
      projectId: brainId,
      projectUrl: target.projectUrl,
      conversionState: 'converted',
    }),
  ]);

  await clearBrainConversion(folder, { stateRoot });
  expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toMatchObject({
    brainId: brainId,
    state: 'active',
  });
  expect(await readBrainConversion(folder, { stateRoot })).toBeNull();
  expect(JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8'))).toEqual({
    formatVersion: 1,
    projectId: brainId,
    generation: expect.any(String),
  });
  expect(await bindingState(brainId)).toBe('active');
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({ kind: 'imported', projectId: brainId }),
  ]);
});

test('a converted folder moved on the same volume is still recognized by its record', async () => {
  const brainId = await importFolder();
  await markBrainConverting(folder, { ...target, stateRoot });
  await markBrainConverted(folder, { ...target, stateRoot });
  const moved = join(base, 'moved-handbook');
  await rename(folder, moved);
  const locator = JSON.parse(await readFile(brainLocatorPath(folder), 'utf8'));
  const locatorPath = brainLocatorPath(moved);
  await mkdir(brainLockDir(moved), { recursive: true });
  await writeFile(
    locatorPath,
    JSON.stringify({ formatVersion: 1, projectId: brainId, generation: locator.generation }),
  );

  expect(await readBrainConversion(moved, { stateRoot })).toMatchObject({
    state: 'converted',
    source: 'record',
    root: moved,
    localProjectId: brainId,
  });
  await expect(
    openLocalBrain({ projectDir: moved, folder: moved, stateRoot }),
  ).rejects.toBeInstanceOf(BrainConvertedError);
});

describe('format 3 locators', () => {
  async function writeConvergedLocator(path: string, brainId: string): Promise<string> {
    const locatorPath = brainLocatorPath(path);
    const { generation } = JSON.parse(await readFile(locatorPath, 'utf8'));
    await writeFile(
      locatorPath,
      JSON.stringify({ formatVersion: 3, projectId: brainId, generation }),
    );
    return generation;
  }

  async function unsandboxedFolderWithLocator(formatVersion: number): Promise<string> {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-conversion-outside-')));
    onTestFinished(() => rm(outside, { recursive: true, force: true }));
    const path = join(outside, 'converged');
    await mkdir(path);
    await mkdir(brainLockDir(path), { recursive: true });
    await writeFile(
      brainLocatorPath(path),
      JSON.stringify({ formatVersion, projectId: randomUUID(), generation: randomUUID() }),
    );
    return path;
  }

  test('a Cloud conversion started and cleared on a format 3 folder leaves it at format 3', async () => {
    const brainId = await importFolder();
    const generation = await writeConvergedLocator(folder, brainId);

    await markBrainConverting(folder, { ...target, stateRoot });
    expect(JSON.parse(await readFile(brainLocatorPath(folder), 'utf8'))).toEqual({
      formatVersion: 3,
      projectId: brainId,
      generation,
      conversion: { state: 'converting', ...target, at: expect.any(String) },
    });

    await clearBrainConversion(folder, { stateRoot });
    expect(JSON.parse(await readFile(brainLocatorPath(folder), 'utf8'))).toEqual({
      formatVersion: 3,
      projectId: brainId,
      generation,
    });
  });

  test('the conversion of a format 3 folder outside any test sandbox reads as not converted', async () => {
    const converged = await unsandboxedFolderWithLocator(3);
    expect(
      await readBrainConversion(converged, { stateRoot: join(converged, '..', 'state') }),
    ).toBeNull();
  });

  test('reading the conversion of a folder a newer format opened is a refusal, not an absent locator', async () => {
    const newer = await unsandboxedFolderWithLocator(4);
    await expect(
      readBrainConversion(newer, { stateRoot: join(newer, '..', 'state') }),
    ).rejects.toBeInstanceOf(NewerBrainLocatorError);
  });
});

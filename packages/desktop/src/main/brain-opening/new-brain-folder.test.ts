import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainCreateRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { openLocalBrain } from '@inkeep/openknowledge-local-brain';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runningAsRoot } from '../../../../../test-support/capabilities.test-helper.ts';
import { restrictFilePermissions } from '../../../../../test-support/file-permissions.test-helper.ts';
import { createFolderQuestion } from './folder-question.ts';
import { createNewBrainFolders, type NewBrainCreated } from './new-brain-folder.ts';

let base: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-new-brain-folder-')));
  const home = join(base, 'home');
  await mkdir(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  stateRoot = join(home, '.openknowledge-cloud');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

function newBrainFolders(options: { readonly created?: NewBrainCreated[] } = {}) {
  return createNewBrainFolders({
    lookupFolderOwner: createFolderQuestion({
      env: process.env,
      onStateRootIgnored: () => undefined,
      onNativeBindingError: () => undefined,
    }),
    created: (created) => options.created?.push(created),
  });
}

function request(parent: string, name: string): BrainCreateRequest {
  return { waiterId: 'create', parent, name, initialName: name, editors: [] };
}

async function brainAt(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'note.md'), '# Note\n');
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  brain.close();
}

describe('the folder a new brain is created in', () => {
  test('is made inside the chosen parent under the typed name, missing parents included', async () => {
    const parent = join(base, 'Documents', 'Brains');
    const prepared = await newBrainFolders().prepareFolder(request(parent, 'Recipes'));
    expect(prepared).toEqual({ kind: 'prepared', folder: join(parent, 'Recipes') });
    expect(readdirSync(join(parent, 'Recipes'))).toEqual([]);
  });

  test('stays inside the chosen parent whatever the typed name holds', async () => {
    const parent = join(base, 'Documents');
    await mkdir(parent);
    const prepared = await newBrainFolders().prepareFolder(request(parent, '../../Outside'));
    if (prepared.kind !== 'prepared') throw new Error(`expected prepared, got ${prepared.kind}`);
    expect(dirname(prepared.folder)).toBe(parent);
    expect(readdirSync(base).sort()).toEqual(['Documents', 'home']);
  });

  test('is refused when the typed name has nothing left once cleaned, and nothing is made', async () => {
    const parent = join(base, 'Documents');
    await mkdir(parent);
    expect(await newBrainFolders().prepareFolder(request(parent, ' ... '))).toMatchObject({
      kind: 'refused',
      reason: 'invalid-args',
    });
    expect(readdirSync(parent)).toEqual([]);
  });

  test('is refused inside an existing brain, and nothing is made', async () => {
    const brain = join(base, 'Documents', 'Team brain');
    await brainAt(brain);
    const before = readdirSync(brain).sort();
    expect(
      await newBrainFolders().prepareFolder(request(join(brain, 'drafts'), 'Inner')),
    ).toMatchObject({
      kind: 'refused',
      reason: 'nested-project',
    });
    expect(readdirSync(brain).sort()).toEqual(before);
  });

  test('reuses an empty folder of that name', async () => {
    const parent = join(base, 'Documents');
    await mkdir(join(parent, 'Recipes'), { recursive: true });
    expect(await newBrainFolders().prepareFolder(request(parent, 'Recipes'))).toEqual({
      kind: 'prepared',
      folder: join(parent, 'Recipes'),
    });
  });

  test('is refused when the parent cannot be written, and nothing is made', async (ctx) => {
    ctx.skip(runningAsRoot, 'root writes through the read-only parent this case sets up');
    const parent = join(base, 'Locked');
    await mkdir(parent);
    const restore = restrictFilePermissions(parent, 0o555, ['AppendData']);
    try {
      expect(await newBrainFolders().prepareFolder(request(parent, 'Recipes'))).toMatchObject({
        kind: 'refused',
        reason: 'mkdir-failed',
      });
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      restore();
    }
  });

  test('is refused when the folder question cannot read where it would go, and nothing is made', async () => {
    const parent = join(base, 'Documents');
    await mkdir(parent);
    const folders = createNewBrainFolders({
      lookupFolderOwner: async () => ({ kind: 'unreadable', detail: 'permission denied' }),
      created: () => undefined,
    });
    expect(await folders.prepareFolder(request(parent, 'Recipes'))).toEqual({
      kind: 'refused',
      reason: 'discovery-failed',
      message: 'permission denied',
    });
    expect(readdirSync(parent)).toEqual([]);
  });

  test('is refused when a folder of that name already holds files', async () => {
    const parent = join(base, 'Documents');
    await mkdir(join(parent, 'Recipes'), { recursive: true });
    await writeFile(join(parent, 'Recipes', 'soup.md'), '# Soup\n');
    expect(await newBrainFolders().prepareFolder(request(parent, 'Recipes'))).toMatchObject({
      kind: 'refused',
      reason: 'target-not-empty',
    });
  });
});

describe('a new brain once its start is ready', () => {
  test('records the folder it was made in as a default create and writes no AI-tool setup into it', async () => {
    const folder = join(base, 'Documents', 'Wiki');
    await brainAt(folder);
    const created: NewBrainCreated[] = [];
    await newBrainFolders({ created }).furnishNewBrain(folder, {
      ...request(dirname(folder), 'Wiki'),
      editors: ['cursor'],
    });
    expect(created).toEqual([{ parent: dirname(folder), flowKind: 'create-new-default' }]);
    expect(existsSync(join(folder, '.cursor'))).toBe(false);
    expect(existsSync(join(folder, '.agents'))).toBe(false);
  });

  test('records a default create whatever its AI tools', async () => {
    const folder = join(base, 'Documents', 'Wiki');
    await brainAt(folder);
    const created: NewBrainCreated[] = [];
    await newBrainFolders({ created }).furnishNewBrain(folder, {
      ...request(dirname(folder), 'Wiki'),
      editors: [],
    });
    expect(created.map((record) => record.flowKind)).toEqual(['create-new-default']);
  });
});

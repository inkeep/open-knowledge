import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainCreateCheckAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { openLocalBrain } from '@inkeep/openknowledge-local-brain';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type InstalledStandIns,
  installWithStandIns,
} from '../window-states/shell-window-main.test-helper.ts';
import { createFolderQuestion } from './folder-question.ts';
import { createNewBrainFolders } from './new-brain-folder.ts';

const CLOUD_SERVER = 'https://cloud.example.test';
const CLOUD_BRAIN_ID = '0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10';

let base: string;
let documents: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-new-brain-check-')));
  const home = join(base, 'home');
  await mkdir(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  stateRoot = join(home, '.openknowledge-cloud');
  documents = join(base, 'Documents');
  await mkdir(documents);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

function installed(): InstalledStandIns {
  const lookupFolderOwner = createFolderQuestion({
    env: process.env,
    onStateRootIgnored: () => undefined,
    onNativeBindingError: () => undefined,
  });
  const main = installWithStandIns({
    lookupFolderOwner,
    newBrainFolders: createNewBrainFolders({
      lookupFolderOwner,
      created: () => undefined,
    }),
  });
  main.registry.open(1);
  return main;
}

function dispatch(main: InstalledStandIns, request: unknown): Promise<unknown> {
  return main.ipc.invoke(
    'ok:local-brains:dispatch',
    main.registry.eventFrom(1),
    request,
  ) as Promise<unknown>;
}

async function brainAt(folder: string, files: 'with a note' | 'empty'): Promise<string> {
  await mkdir(folder, { recursive: true });
  if (files === 'with a note') await writeFile(join(folder, 'note.md'), '# Note\n');
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  const { projectId: brainId } = brain;
  brain.close();
  return brainId;
}

async function folderSyncList(contents: string): Promise<void> {
  await mkdir(join(stateRoot, 'background'), { recursive: true });
  await writeFile(join(stateRoot, 'background', 'folder-bindings.json'), contents);
}

async function syncedFolderAt(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await folderSyncList(
    JSON.stringify({
      bindings: [{ projectUrl: `${CLOUD_SERVER}/brains/${CLOUD_BRAIN_ID}`, folder }],
    }),
  );
}

interface Asked {
  readonly answer: BrainCreateCheckAnswer;
  readonly madeByTheRead: readonly string[];
  readonly startsAskedByTheRead: number;
}

async function check(main: InstalledStandIns, parent: string, name: string): Promise<Asked> {
  const before = existsSync(parent) ? readdirSync(parent) : [];
  const result = await dispatch(main, { kind: 'check-create', parent, name });
  const after = existsSync(parent) ? readdirSync(parent) : [];
  expect(result).toMatchObject({ kind: 'check-create' });
  return {
    answer: (result as { readonly result: BrainCreateCheckAnswer }).result,
    madeByTheRead: after.filter((entry) => !before.includes(entry)),
    startsAskedByTheRead: main.starts.requests.length,
  };
}

function create(
  main: InstalledStandIns,
  parent: string,
  name: string,
  initialName = name,
): Promise<unknown> {
  return dispatch(main, {
    kind: 'create',
    waiterId: 'create',
    parent,
    name,
    initialName,
    editors: [],
  });
}

describe('the check New brain asks before Create, asked about the same folders as Create', () => {
  test('a free location: the check answers free and makes nothing, and Create makes the folder and starts a brain there', async () => {
    const main = installed();
    const asked = await check(main, documents, 'Recipes- 飲み物');
    expect(asked).toEqual({ answer: { kind: 'free' }, madeByTheRead: [], startsAskedByTheRead: 0 });

    const created = create(main, documents, 'Recipes- 飲み物', '  Recipes: 飲み物  ');
    const start = await main.starts.nextStart();
    expect(start.request.target).toEqual({
      kind: 'folder',
      folder: join(documents, 'Recipes- 飲み物'),
      initialName: 'Recipes: 飲み物',
    });
    expect(readdirSync(join(documents, 'Recipes- 飲み物'))).toEqual([]);
    await dispatch(main, { kind: 'cancel', waiterId: 'create' });
    expect(await created).toEqual({ kind: 'create', result: { kind: 'stopped-waiting' } });
  });

  test('when the background process drops before answering, Create asks it again for the same folder and typed name', async () => {
    const main = installed();
    const created = create(main, documents, 'Recipes- 飲み物', '  Recipes: 飲み物  ');
    const start = await main.starts.nextStart();
    main.host.setStatus('could-not-start');
    start.answer({
      kind: 'failed',
      failure: { kind: 'background-disconnected', message: 'stopped' },
    });
    main.host.setStatus('running');
    const retried = await main.starts.nextStart();
    expect(retried.request.target).toEqual({
      kind: 'folder',
      folder: join(documents, 'Recipes- 飲み物'),
      initialName: 'Recipes: 飲み物',
    });
    await dispatch(main, { kind: 'cancel', waiterId: 'create' });
    expect(await created).toEqual({ kind: 'create', result: { kind: 'stopped-waiting' } });
  });

  test('a name with nothing left once cleaned: both refuse it as invalid', async () => {
    const main = installed();
    const asked = await check(main, documents, ' ... ');
    expect(asked).toEqual({
      answer: { kind: 'invalid-args' },
      madeByTheRead: [],
      startsAskedByTheRead: 0,
    });
    expect(await create(main, documents, ' ... ')).toMatchObject({
      result: { kind: 'create-failed', reason: 'invalid-args' },
    });
  });

  test('inside a local brain: the check names that brain by its id and folder, and Create refuses it as inside a brain', async () => {
    const team = join(documents, 'Team brain');
    const brainId = await brainAt(team, 'with a note');
    const main = installed();
    const asked = await check(main, join(team, 'drafts'), 'Inner');
    expect(asked).toEqual({
      answer: { kind: 'nested-project', brain: { host: 'device', brainId }, folder: team },
      madeByTheRead: [],
      startsAskedByTheRead: 0,
    });
    expect(await create(main, join(team, 'drafts'), 'Inner')).toMatchObject({
      result: { kind: 'create-failed', reason: 'nested-project' },
    });
    expect(existsSync(join(team, 'drafts'))).toBe(false);
  });

  test("a brain's own empty folder as the new brain's name: both answer that the location is that brain", async () => {
    const team = join(documents, 'Team brain');
    const brainId = await brainAt(team, 'empty');
    const main = installed();
    expect((await check(main, documents, 'Team brain')).answer).toEqual({
      kind: 'nested-project',
      brain: { host: 'device', brainId },
      folder: team,
    });
    expect(await create(main, documents, 'Team brain')).toMatchObject({
      result: { kind: 'create-failed', reason: 'nested-project' },
    });
  });

  test("inside a Cloud brain's synced folder: the check names that Cloud brain and its folder, and Create refuses it as inside a brain", async () => {
    const synced = join(documents, 'Synced');
    await syncedFolderAt(synced);
    const main = installed();
    const asked = await check(main, join(synced, 'notes'), 'Inner');
    expect(asked).toEqual({
      answer: {
        kind: 'nested-project',
        brain: { host: 'cloud', server: CLOUD_SERVER, brainId: CLOUD_BRAIN_ID },
        folder: synced,
      },
      madeByTheRead: [],
      startsAskedByTheRead: 0,
    });
    expect(await create(main, join(synced, 'notes'), 'Inner')).toMatchObject({
      result: { kind: 'create-failed', reason: 'nested-project' },
    });
  });

  test('the folder question cannot read its records: both answer that the location could not be read', async () => {
    await folderSyncList('{ not json');
    const main = installed();
    const asked = await check(main, documents, 'Recipes');
    expect(asked).toEqual({
      answer: { kind: 'discovery-failed' },
      madeByTheRead: [],
      startsAskedByTheRead: 0,
    });
    expect(await create(main, documents, 'Recipes')).toMatchObject({
      result: { kind: 'create-failed', reason: 'discovery-failed' },
    });
    expect(readdirSync(documents)).toEqual([]);
  });

  test('a folder of that name already holds files: both answer that the target is taken', async () => {
    await mkdir(join(documents, 'Recipes'));
    await writeFile(join(documents, 'Recipes', 'soup.md'), '# Soup\n');
    const main = installed();
    const asked = await check(main, documents, 'Recipes');
    expect(asked).toEqual({
      answer: { kind: 'target-not-empty' },
      madeByTheRead: [],
      startsAskedByTheRead: 0,
    });
    expect(await create(main, documents, 'Recipes')).toMatchObject({
      result: { kind: 'create-failed', reason: 'target-not-empty' },
    });
  });
});

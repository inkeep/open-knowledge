import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { answerBrainQuestion } from './answer.ts';
import { prepareBrainFolder } from './brain-folder-preparation.ts';
import { BRAIN_ANSWER_SCHEMAS, type BrainQuestion } from './questions.ts';

let root: string;

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-prepare-folder-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const discovery = () => ({ stateRoot: join(root, 'state') });

async function asked<Kind extends 'prepare-folder' | 'undo-folder'>(
  question: Extract<BrainQuestion, { readonly kind: Kind }>,
) {
  return BRAIN_ANSWER_SCHEMAS[question.kind].parse(await answerBrainQuestion(question));
}

test('the helper makes and sets up a new folder, and undoing removes all of it', async () => {
  const folder = join(root, 'made', 'notes');
  const prepared = await asked({
    kind: 'prepare-folder',
    folder,
    source: 'new',
    discovery: discovery(),
  });
  expect(prepared).toEqual({
    kind: 'ready',
    projectRoot: folder,
    made: { firstMade: join(root, 'made'), setUp: brainStateRoot(folder) },
  });
  expect(existsSync(join(brainStateRoot(folder), '.openknowledge'))).toBe(true);
  if (prepared.kind !== 'ready') throw new Error('Expected a ready folder');
  expect(await asked({ kind: 'undo-folder', folder, made: prepared.made })).toEqual({
    undone: true,
  });
  expect(existsSync(join(root, 'made'))).toBe(false);
});

test('a folder whose only entries are an unfinished set-up and Finder metadata is still empty', async () => {
  const folder = join(root, 'notes');
  mkdirSync(join(folder, '.openknowledge'), { recursive: true });
  writeFileSync(join(folder, '.DS_Store'), '');
  writeFileSync(join(folder, 'Thumbs.db'), '');
  expect(
    await asked({ kind: 'prepare-folder', folder, source: 'new', discovery: discovery() }),
  ).toMatchObject({ kind: 'ready', made: { firstMade: null, setUp: brainStateRoot(folder) } });
});

test('a folder with notes is not empty for a new brain', async () => {
  const folder = join(root, 'notes');
  mkdirSync(folder);
  writeFileSync(join(folder, 'hello.md'), '# Hello\n');
  expect(
    await asked({ kind: 'prepare-folder', folder, source: 'new', discovery: discovery() }),
  ).toEqual({ kind: 'not-empty' });
  expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
});

test('in the Cloud app, undoing removes the set-up kept outside the folder as well as the folder', async () => {
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const folders = join(home, '.openknowledge', 'folders');
  const folder = join(root, 'made', 'notes');
  const prepared = await asked({
    kind: 'prepare-folder',
    folder,
    source: 'new',
    discovery: discovery(),
  });
  if (prepared.kind !== 'ready') throw new Error('Expected a ready folder');
  expect(readdirSync(folders)).toHaveLength(1);
  expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
  expect(await asked({ kind: 'undo-folder', folder, made: prepared.made })).toEqual({
    undone: true,
  });
  expect(readdirSync(folders)).toEqual([]);
  expect(existsSync(join(root, 'made'))).toBe(false);
});

test('in the Cloud app, a folder whose set-up is already kept outside it records nothing to undo', async () => {
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const folder = join(root, 'notes');
  mkdirSync(folder);
  const first = await asked({
    kind: 'prepare-folder',
    folder,
    source: 'new',
    discovery: discovery(),
  });
  if (first.kind !== 'ready') throw new Error('Expected a ready folder');
  const again = await asked({
    kind: 'prepare-folder',
    folder,
    source: 'new',
    discovery: discovery(),
  });
  expect(again).toMatchObject({ kind: 'ready', made: { firstMade: null, setUp: null } });
});

test("a set-up another command made while this create ran is not recorded as this create's", async () => {
  const folder = join(root, 'notes');
  mkdirSync(folder);
  const prepared = await prepareBrainFolder(
    { folder, source: 'new' },
    {
      lookupOwner: async (asked) => ({ kind: 'untied', asked }),
      setUp: async (at) => {
        initContent(at);
        return { kind: 'ready', brainRoot: at, initialized: false };
      },
    },
  );
  expect(prepared).toMatchObject({ kind: 'ready', made: { firstMade: null, setUp: null } });
  if (prepared.kind !== 'ready') throw new Error('Expected a ready folder');
  await asked({ kind: 'undo-folder', folder, made: prepared.made });
  expect(existsSync(join(brainStateRoot(folder), '.openknowledge'))).toBe(true);
});

test('in the Cloud app, undo leaves set-up that a server now holds, and says it was not undone', async () => {
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const folders = join(home, '.openknowledge', 'folders');
  const folder = join(root, 'made', 'notes');
  const prepared = await asked({
    kind: 'prepare-folder',
    folder,
    source: 'new',
    discovery: discovery(),
  });
  if (prepared.kind !== 'ready') throw new Error('Expected a ready folder');
  mkdirSync(brainLockDir(folder), { recursive: true });
  writeFileSync(join(brainLockDir(folder), 'server.lock'), '{}');
  expect(await asked({ kind: 'undo-folder', folder, made: prepared.made })).toEqual({
    undone: false,
  });
  expect(readdirSync(folders)).toHaveLength(1);
  expect(existsSync(folder)).toBe(true);
});

test('a failed set-up of a folder an earlier version kept its settings in leaves those settings in the moved folder', async () => {
  const folder = join(root, 'notes');
  mkdirSync(join(folder, '.open-knowledge'), { recursive: true });
  writeFileSync(join(folder, '.open-knowledge', 'config.yml'), 'validation:\n  links: off\n');

  const prepared = await prepareBrainFolder(
    { folder, source: 'existing' },
    {
      lookupOwner: async (asked) => ({ kind: 'untied', asked }),
      setUp: async () => {
        throw new Error('set-up failed');
      },
    },
  );

  expect(prepared).toMatchObject({ kind: 'setup-failed' });
  expect(readFileSync(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toBe(
    'validation:\n  links: off\n',
  );
  expect(existsSync(join(folder, '.open-knowledge'))).toBe(false);
});

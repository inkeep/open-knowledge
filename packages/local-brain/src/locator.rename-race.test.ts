import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { identifyRoot, type RootIdentity } from './inventory.ts';
import {
  type BrainLocator,
  publishBrainLocator,
  readBrainLocator,
  readBrainLocatorSync,
} from './locator.ts';

type Call = 'lstat' | 'read';

const race = vi.hoisted(() => ({
  arm: undefined as undefined | { call: Call; nth: number; seen: number; rename: () => void },
  before(call: Call, path: string) {
    const armed = race.arm;
    if (!armed || armed.call !== call || !path.endsWith('project.json')) return;
    armed.seen += 1;
    if (armed.seen !== armed.nth) return;
    race.arm = undefined;
    armed.rename();
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: Parameters<typeof actual.lstatSync>[0], options?: object) => {
    race.before('lstat', String(path));
    return actual.lstatSync(path, options);
  }) as typeof actual.lstatSync;
  const readFileSync = ((path: Parameters<typeof actual.readFileSync>[0], options?: object) => {
    race.before('read', String(path));
    return actual.readFileSync(path, options as never);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, lstatSync, readFileSync }, lstatSync, readFileSync };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = (async (path: Parameters<typeof actual.lstat>[0], options?: object) => {
    race.before('lstat', String(path));
    return actual.lstat(path, options as never);
  }) as typeof actual.lstat;
  const readFile = (async (path: Parameters<typeof actual.readFile>[0], options?: object) => {
    race.before('read', String(path));
    return actual.readFile(path, options as never);
  }) as typeof actual.readFile;
  return { ...actual, default: { ...actual, lstat, readFile }, lstat, readFile };
});

let root: RootIdentity;
let locator: BrainLocator;
let renameSync: (from: string, to: string) => void;

beforeEach(async () => {
  ({ renameSync } = await vi.importActual<typeof import('node:fs')>('node:fs'));
  root = await identifyRoot(await mkdtemp(join(tmpdir(), 'ok-locator-rename-race-')));
  locator = { formatVersion: 1, projectId: randomUUID(), generation: randomUUID() };
  await publishBrainLocator(root, locator, 2);
  const local = brainLockDir(root.path);
  await rename(join(local, 'brain.json'), join(local, 'project.json'));
});

afterEach(async () => {
  race.arm = undefined;
  await rm(root.path, { recursive: true, force: true });
});

function renameLandsAt(call: Call, nth: number) {
  const local = brainLockDir(root.path);
  race.arm = {
    call,
    nth,
    seen: 0,
    rename: () => renameSync(join(local, 'project.json'), join(local, 'brain.json')),
  };
}

test.each([
  ['between looking for the two names', 'lstat', 1],
  ['between choosing project.json and looking at it', 'lstat', 2],
  ['between looking at project.json and reading it', 'read', 1],
] as const)(
  'a reader without the lock still finds a brain file renamed %s',
  async (_when, call, nth) => {
    renameLandsAt(call, nth);
    expect(readBrainLocatorSync(root.path, 2)).toEqual(locator);
    expect(race.arm).toBeUndefined();

    const local = brainLockDir(root.path);
    renameSync(join(local, 'brain.json'), join(local, 'project.json'));
    renameLandsAt(call, nth);
    expect(await readBrainLocator(root, 2)).toEqual(locator);
    expect(race.arm).toBeUndefined();
  },
);

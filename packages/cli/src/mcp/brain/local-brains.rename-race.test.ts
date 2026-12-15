import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { findStartupFolder } from './starting-place.ts';

const race = vi.hoisted(() => ({
  rename: undefined as undefined | (() => void),
  before(path: string) {
    const rename = race.rename;
    if (rename === undefined || !path.endsWith('project.json')) return;
    race.rename = undefined;
    rename();
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: Parameters<typeof actual.lstatSync>[0], options?: object) => {
    race.before(String(path));
    return actual.lstatSync(path, options);
  }) as typeof actual.lstatSync;
  return { ...actual, default: { ...actual, lstatSync }, lstatSync };
});

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await realpath(await mkdtemp(resolve(tmpdir(), 'ok-startup-rename-race-')));
});

afterEach(async () => {
  race.rename = undefined;
  await rm(tmpDir, { recursive: true, force: true });
});

test('a brain folder whose brain file is renamed while it is looked up is not offered as a folder to add', async () => {
  const { renameSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const folder = resolve(tmpDir, 'Handbook');
  const local = resolve(folder, '.openknowledge', 'local');
  mkdirSync(local, { recursive: true });
  writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
  writeFileSync(resolve(local, 'project.json'), '{}', 'utf-8');
  race.rename = () => renameSync(resolve(local, 'project.json'), resolve(local, 'brain.json'));

  expect(findStartupFolder(folder, resolve(tmpDir, 'state'))).toBeUndefined();
  expect(race.rename).toBeUndefined();
});

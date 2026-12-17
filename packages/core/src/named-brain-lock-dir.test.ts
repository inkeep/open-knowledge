import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  brainStateRoot,
  folderOfBrainState,
  isFolderStateRoot,
  recordBrainStateFolder,
} from './named-brain-lock-dir.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

let home: string;

beforeEach(() => {
  home = fs.realpathSync(mkdtempSync(join(tmpdir(), 'ok-state-folder-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(fs.writeFileSync).mockReset();
  rmSync(home, { recursive: true, force: true });
});

function failNextWriteAfterTruncating(): void {
  const actual = vi.mocked(fs.writeFileSync).getMockImplementation();
  vi.mocked(fs.writeFileSync).mockImplementationOnce((path) => {
    actual?.(path, '');
    throw Object.assign(new Error('EFBIG: file too large, write'), { code: 'EFBIG' });
  });
}

test('a setup rerun whose folder record write fails after truncating it keeps the saved content folder', () => {
  const folder = join(home, 'notes');
  mkdirSync(folder);
  recordBrainStateFolder(folder);
  const stateRoot = brainStateRoot(folder);
  expect(stateRoot).not.toBe(folder);
  expect(folderOfBrainState(stateRoot)).toBe(folder);

  failNextWriteAfterTruncating();
  expect(() => recordBrainStateFolder(folder)).toThrow(/EFBIG/);

  expect(folderOfBrainState(stateRoot)).toBe(folder);
});

test('state paths do not nest when resolved again', () => {
  const state = brainStateRoot(join(home, 'notes'));
  expect(brainStateRoot(state)).toBe(state);
});

test.each(['.openknowledge', '.openknowledge-dev', '.openknowledge-beta', '.openknowledge-cloud'])(
  'keeps managed files in %s isolated from regular folder state',
  (profile) => {
    const managed = join(home, profile, 'agent-sessions', 'workspaces', 'test');
    expect(brainStateRoot(managed)).toBe(managed);
  },
);

test('a single-file session keeps its temporary state beside the session', () => {
  const session = join(tmpdir(), 'ok-ephemeral-test');
  expect(brainStateRoot(session)).toBe(session);
});

test('state below a linked product home never gets hashed a second time', () => {
  const target = join(home, 'app-data');
  mkdirSync(target);
  fs.symlinkSync(target, join(home, '.openknowledge'), 'junction');
  const notes = join(home, 'notes');
  mkdirSync(notes);
  recordBrainStateFolder(notes);
  const state = brainStateRoot(notes);
  expect(brainStateRoot(state)).toBe(state);
  expect(folderOfBrainState(state)).toBe(notes);
  expect(isFolderStateRoot(fs.realpathSync(state))).toBe(true);
});

test('a folder record pointing at different notes cannot redirect cleanup', () => {
  const notes = join(home, 'notes');
  recordBrainStateFolder(notes);
  const state = brainStateRoot(notes);
  fs.writeFileSync(join(state, 'folder.json'), JSON.stringify({ folder: join(home, 'other') }));
  expect(folderOfBrainState(state)).toBe(state);
});

test('a relocated internal home remains managed when reached through the real path', () => {
  const name = '.openknowledge-internal-0011223344556677';
  const target = join(home, 'elsewhere', name);
  mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, join(home, name), 'junction');
  expect(brainStateRoot(target)).toBe(target);
});

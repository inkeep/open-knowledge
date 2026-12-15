import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  brainStateRoot,
  folderOfBrainState,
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

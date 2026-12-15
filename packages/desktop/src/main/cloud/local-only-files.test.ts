import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OkAssetOpenResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createLocalOnlyFiles } from './local-only-files.ts';

const BRAIN = 'https://app.example.test/acme/handbook';

let folder: string;
let opened: string[];
let revealed: string[];
let openAnswer: OkAssetOpenResult;

function write(relPath: string, body = 'x'): void {
  const absolute = join(folder, relPath);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, body);
}

function files(bound: string | null = folder) {
  return createLocalOnlyFiles({
    boundFolder: (brainUrl) => (brainUrl === BRAIN ? bound : null),
    openSafely: async (root, relPath) => {
      opened.push(join(root, relPath));
      return openAnswer;
    },
    showItemInFolder: (absolutePath) => revealed.push(absolutePath),
  });
}

beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'local-only-files-')));
  opened = [];
  revealed = [];
  openAnswer = { ok: true };
  write('notes/plan.md');
  write('.gitignore');
  write('.github/workflows/ci.yml');
  write('.git/HEAD');
  write('.git/config');
  write('.claude/settings.json');
  write('.claude/skills/review/SKILL.md');
  write('.env');
  write('.DS_Store');
  write('node_modules/x/index.js');
  write('.next/server.js');
  write('apps/web/.env.local');
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe('listing', () => {
  test('lists only the dot entries of a directory that folder sync always keeps local', async () => {
    const { result } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '',
      limit: 50,
    });

    expect(result).toMatchObject({ ok: true, nextCursor: null, totalCount: 3 });
    expect(result.ok && result.entries).toEqual([
      { name: '.claude', kind: 'folder' },
      { name: '.env', kind: 'file' },
      { name: '.git', kind: 'folder' },
    ]);
  });

  test('lists inside an agent folder, including the skills folder whose skills also sync', async () => {
    const { result } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '.claude',
      limit: 50,
    });

    expect(result.ok && result.entries).toEqual([
      { name: 'settings.json', kind: 'file' },
      { name: 'skills', kind: 'folder' },
    ]);
  });

  test('leaves out a skill file, which syncs', async () => {
    const { result } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '.claude/skills/review',
      limit: 50,
    });

    expect(result.ok && result.entries).toEqual([]);
  });

  test('lists dot entries inside a synced folder', async () => {
    const { result } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: 'apps/web',
      limit: 50,
    });

    expect(result.ok && result.entries).toEqual([{ name: '.env.local', kind: 'file' }]);
  });

  test('pages through a large directory with a cursor', async () => {
    const { result: first } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '.git',
      limit: 1,
    });
    expect(first).toMatchObject({
      ok: true,
      entries: [{ name: 'HEAD', kind: 'file' }],
      nextCursor: '1',
      totalCount: 2,
    });

    const { result: second } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '.git',
      cursor: '1',
      limit: 1,
    });
    expect(second).toMatchObject({
      ok: true,
      entries: [{ name: 'config', kind: 'file' }],
      nextCursor: null,
    });
  });

  test('a new entry outside the first page changes the one-entry probe revision even when the directory mtime does not', async () => {
    const sameTick = new Date('2026-01-01T00:00:00Z');
    utimesSync(join(folder, '.git'), sameTick, sameTick);
    const { result: before } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '.git',
      limit: 1,
    });
    write('.git/ORIG_HEAD');
    utimesSync(join(folder, '.git'), sameTick, sameTick);
    const { result: after } = await files().list(BRAIN, {
      kind: 'local-only-list',
      path: '.git',
      limit: 1,
    });

    expect(before.ok && after.ok).toBe(true);
    if (before.ok && after.ok) {
      expect(after.entries).toEqual(before.entries);
      expect(after.totalCount).toBe(before.totalCount + 1);
      expect(after.revision).not.toBe(before.revision);
    }
  });

  test.each([
    ['a window with no Cloud project', null, '', 'not-cloud-window'],
    ['a path that climbs out of the folder', BRAIN, '../elsewhere', 'invalid-request'],
    ['the parent folder', BRAIN, '..', 'invalid-request'],
    ['an absolute path', BRAIN, '/etc', 'invalid-request'],
  ])('refuses %s', async (_label, brainUrl, path, reason) => {
    const { result } = await files().list(brainUrl, { kind: 'local-only-list', path, limit: 50 });
    expect(result).toEqual({ ok: false, reason });
  });

  test('refuses a brain with no linked folder', async () => {
    const { result } = await files(null).list(BRAIN, {
      kind: 'local-only-list',
      path: '',
      limit: 50,
    });
    expect(result).toEqual({ ok: false, reason: 'not-bound' });
  });

  test('refuses to follow a symlinked directory out of the folder', async () => {
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'local-only-outside-')));
    try {
      writeFileSync(join(outside, '.secret'), 'x');
      symlinkSync(outside, join(folder, '.linked'));
      const { result } = await files().list(BRAIN, {
        kind: 'local-only-list',
        path: '.linked',
        limit: 50,
      });
      expect(result).toEqual({ ok: false, reason: 'path-escape' });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('opening', () => {
  test('opens a disk-only file from the linked folder', async () => {
    const { result } = await files().open(BRAIN, {
      kind: 'local-only-open',
      relPath: '.claude/settings.json',
    });

    expect(result).toEqual({ ok: true, outcome: 'opened' });
    expect(opened).toEqual([join(folder, '.claude/settings.json')]);
  });

  test('reveals the file when it cannot be opened safely', async () => {
    openAnswer = { ok: false, reason: 'extension-blocked' };
    const { result } = await files().open(BRAIN, {
      kind: 'local-only-open',
      relPath: '.git/HEAD',
    });

    expect(result).toEqual({ ok: true, outcome: 'revealed' });
    expect(revealed).toEqual([join(folder, '.git/HEAD')]);
  });

  test('reveals a disk-only folder', async () => {
    const { result } = await files().open(BRAIN, { kind: 'local-only-open', relPath: '.git' });

    expect(result).toEqual({ ok: true, outcome: 'revealed' });
    expect(revealed).toEqual([join(folder, '.git')]);
    expect(opened).toEqual([]);
  });

  test('refuses a file that syncs, which opens through the synced path', async () => {
    const { result } = await files().open(BRAIN, {
      kind: 'local-only-open',
      relPath: 'notes/plan.md',
    });

    expect(result).toEqual({ ok: false, reason: 'not-found' });
    expect(opened).toEqual([]);
  });
});

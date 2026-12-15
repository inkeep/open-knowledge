import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { AppProductRead } from './app-product';
import { isolatedHomesOf } from './smoke-test';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function mainRead(home: string | null): AppProductRead {
  return {
    kind: 'read',
    pid: 1,
    launch: 'unpackaged',
    product: 'cloud',
    home,
    channel: 'cloud',
    executable: 'Electron',
    packaged: false,
  };
}

test('stops hosts in the homes main reported as well as the declared ones, once per real path', () => {
  const runner = tempDir('ok-runner-home-');
  const declared = tempDir('ok-declared-home-');
  const undeclared = tempDir('ok-undeclared-home-');
  const alias = join(tempDir('ok-alias-'), 'declared');
  symlinkSync(declared, alias);

  expect(
    isolatedHomesOf([declared], [mainRead(alias), mainRead(undeclared), mainRead(null)], runner),
  ).toEqual([declared, undeclared]);
});

test('leaves out a runner home main reported, but keeps a declared one so its stop refuses loudly', () => {
  const runner = tempDir('ok-runner-home-');

  expect(isolatedHomesOf([], [mainRead(runner)], runner)).toEqual([]);
  expect(isolatedHomesOf([runner], [], runner)).toEqual([runner]);
});

test('ignores an app whose main never reported its home', () => {
  const runner = tempDir('ok-runner-home-');
  const unread: AppProductRead = { kind: 'unread', pid: 2, launch: 'packaged', reason: 'gone' };

  expect(isolatedHomesOf([], [unread], runner)).toEqual([]);
});

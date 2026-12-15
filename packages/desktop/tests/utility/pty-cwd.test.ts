import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { parseLsofCwds, readPtyCwds } from '../../src/utility/pty-cwd.ts';

const children: ChildProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    children.splice(0).map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once('close', () => resolve());
          child.kill('SIGKILL');
        }),
    ),
  );
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function idleChildIn(cwd: string): ChildProcess {
  const child = spawn(
    process.execPath,
    ['-e', "process.stdin.on('end', () => process.exit(0)); process.stdin.resume();"],
    { cwd, env: {}, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  children.push(child);
  return child;
}

function scratchFolder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pty-cwd-')));
  roots.push(root);
  return root;
}

describe('parseLsofCwds', () => {
  test("reads each process's working folder from lsof's field output", () => {
    const output = [
      'p4242',
      'fcwd',
      'n/Users/me/notes/drafts',
      'p4343',
      'fcwd',
      'n/Users/me/a folder with spaces',
      'p4444',
      'fcwd',
      '',
    ].join('\n');
    expect([...parseLsofCwds(output)]).toEqual([
      [4242, '/Users/me/notes/drafts'],
      [4343, '/Users/me/a folder with spaces'],
    ]);
  });
});

describe.runIf(process.platform === 'linux' || process.platform === 'darwin')(
  'readPtyCwds on this platform',
  () => {
    test('reads the working folder of a running process, including a non-ASCII name', async () => {
      const folder = join(scratchFolder(), 'Документы 文件');
      mkdirSync(folder);
      const child = idleChildIn(folder);
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve());
        child.once('error', reject);
      });
      const pid = child.pid;
      if (pid === undefined) throw new Error('the child has no pid');
      expect([...readPtyCwds(process.platform, [pid])]).toEqual([[pid, folder]]);
    });

    test('a process that has exited reports no folder', async () => {
      const child = idleChildIn(scratchFolder());
      const pid = child.pid;
      if (pid === undefined) throw new Error('the child has no pid');
      await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
        child.stdin?.end();
      });
      const warnings: Record<string, unknown>[] = [];
      expect(
        readPtyCwds(process.platform, [pid], { warn: (event) => warnings.push(event) }).size,
      ).toBe(0);
      if (process.platform === 'linux')
        expect(warnings).toEqual([{ event: 'pty-host-cwd-read-failed', code: 'ENOENT' }]);
    });
  },
);

test('Windows reads no working folder, so a tab keeps its launch folder', () => {
  expect(readPtyCwds('win32', [process.pid]).size).toBe(0);
});

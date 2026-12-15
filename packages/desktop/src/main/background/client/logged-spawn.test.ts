import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { spawnLoggedProcess } from './logged-spawn.ts';

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

test('a launched background process writes its stderr to the host log, appending', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-log-'));
  const logPath = join(root, 'state', 'host.log');
  const spec = {
    file: process.execPath,
    args: ['-e', 'process.stderr.write("native fault\\n")'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  };
  const warn = () => undefined;
  await once(spawnLoggedProcess(spec, logPath, warn), 'exit');
  await once(spawnLoggedProcess(spec, logPath, warn), 'exit');
  expect(readFileSync(logPath, 'utf8')).toBe('native fault\nnative fault\n');
});

test('a host log that cannot be opened is logged with its path and still lets the process start', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-log-'));
  const blocker = join(root, 'not-a-dir');
  writeFileSync(blocker, '');
  const warned: Record<string, unknown>[] = [];
  const child = spawnLoggedProcess(
    { file: process.execPath, args: ['-e', 'process.exit(3)'], env: process.env },
    join(blocker, 'host.log'),
    (fields) => warned.push(fields),
  );
  const [code] = await once(child, 'exit');
  expect(code).toBe(3);
  expect(warned).toEqual([
    expect.objectContaining({ logPath: join(blocker, 'host.log'), err: expect.any(Error) }),
  ]);
});

test('a process that cannot be spawned leaves the launcher error in the host log', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-log-'));
  const logPath = join(root, 'state', 'host.log');
  const child = spawnLoggedProcess(
    { file: join(root, 'missing-host'), args: [], env: process.env },
    logPath,
    () => undefined,
  );
  const [error] = await once(child, 'error');
  const rows = readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
  expect(rows).toEqual([
    expect.objectContaining({
      name: 'background-host',
      phase: 'host-spawn-failed',
      error: (error as Error).message,
    }),
  ]);
});

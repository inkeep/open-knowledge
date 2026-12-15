import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type {
  DetachedLaunchReply,
  DetachedLaunchRequest,
} from '../main/background/client/detached-launch.ts';
import { serveDetachedLaunch } from './detached-launch.ts';

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function launcherReply(request: DetachedLaunchRequest): Promise<DetachedLaunchReply> {
  const parent = new EventEmitter();
  const replied = new Promise<DetachedLaunchReply>((resolve) => {
    serveDetachedLaunch({
      once: (event, handler) => parent.once(event, handler),
      postMessage: resolve,
    });
  });
  parent.emit('message', { data: request });
  return replied;
}

test('a launch whose program starts replies that it started, with the log warning', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-detached-launch-'));
  const notADirectory = join(root, 'not-a-dir');
  writeFileSync(notADirectory, '');
  const logPath = join(notADirectory, 'host.log');
  expect(
    await launcherReply({
      file: process.execPath,
      args: ['-e', ''],
      env: process.env,
      logPath,
    }),
  ).toEqual({
    kind: 'started',
    logWarning: { message: expect.any(String), fields: { logPath, err: expect.any(String) } },
  });
});

test('a launch whose program cannot be started replies that it failed, with the reason', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-detached-launch-'));
  const missingProgram = join(root, 'missing-program');
  expect(
    await launcherReply({
      file: missingProgram,
      args: [],
      env: {},
      logPath: join(root, 'host.log'),
    }),
  ).toEqual({
    kind: 'failed',
    error: expect.stringMatching(/ENOENT/),
  });
});

test('a launch the system refuses outright replies that it failed, with the reason and the log warning', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-detached-launch-'));
  const notADirectory = join(root, 'not-a-dir');
  writeFileSync(notADirectory, '');
  const logPath = join(notADirectory, 'host.log');
  expect(
    await launcherReply({
      file: join(notADirectory, 'program'),
      args: [],
      env: {},
      logPath,
    }),
  ).toEqual({
    kind: 'failed',
    error: expect.any(String),
    logWarning: { message: expect.any(String), fields: { logPath, err: expect.any(String) } },
  });
});

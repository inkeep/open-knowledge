import childProcess, { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  LAUNCH_REQUEST_MAX_AGE_MS,
  readLaunchRequest,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import type { ElectronApplication } from '@playwright/test';
import { expect, onTestFinished, test, vi } from 'vitest';
import { stopBackgroundHosts } from './background-host-cleanup';
import { AppCleanupIncompleteError } from './electron-cleanup';
import { PACKAGED_APP_ENV, resolveDesktopTarget } from './launch-desktop';
import { rememberLaunchHome } from './launch-readiness';
import { closeAppForRelaunch } from './settings-surface';

test('retains background cleanup diagnostics when app closure fails before relaunch', async () => {
  const stdout = new PassThrough();
  const handleSignals: number[] = [];
  const proc = Object.assign(new EventEmitter() as ChildProcess, {
    pid: 4_194_327,
    exitCode: 0,
    signalCode: null,
    stdio: [null, stdout, null, null, null],
    kill: ChildProcess.prototype.kill,
    _handle: {
      kill: (signal: number) => {
        handleSignals.push(signal);
        return 0;
      },
    },
  });
  const closeRequested = Promise.withResolvers<void>();
  const app = {
    process: () => proc,
    close: () => closeRequested.promise,
  } as ElectronApplication;
  let closeWork: Promise<unknown> | undefined;
  const home = mkdtempSync(join(tmpdir(), 'ok-relaunch-report-'));
  onTestFinished(async () => {
    stdout.destroy();
    proc.emit('close', proc.exitCode, proc.signalCode);
    closeRequested.resolve();
    await closeWork;
    proc.removeAllListeners();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const signalSends: Parameters<typeof process.kill>[] = [];
  vi.spyOn(process, 'kill').mockImplementation((...args) => {
    signalSends.push(args);
    return true;
  });
  const spawns = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
    throw new Error('unexpected subprocess during relaunch diagnostics');
  });
  syncBuiltinESMExports();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const now = new Date('2026-11-14T00:00:00.000Z');
  vi.setSystemTime(now);
  vi.stubEnv(PACKAGED_APP_ENV, join(home, 'packaged-app'));
  vi.stubEnv('OK_DESKTOP_VARIANT', 'cloud');
  expect(resolveDesktopTarget().mode).toBe('packaged');
  rememberLaunchHome(app, home);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const request = writeLaunchRequest(paths, { trigger: 'app' }, now);
  expect(readLaunchRequest(paths)).toEqual(request);
  vi.setSystemTime(now.getTime() + LAUNCH_REQUEST_MAX_AGE_MS + 1);
  expect(readLaunchRequest(paths)).toBeNull();
  const hostErrors = await stopBackgroundHosts([home], 'quit');
  expect(hostErrors).toEqual([
    expect.objectContaining({ message: expect.stringContaining(paths.launchRequestPath) }),
  ]);

  const timerArmed = Promise.withResolvers<void>();
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((...args) => {
    const timer = schedule(...args);
    timerArmed.resolve();
    return timer;
  });
  closeWork = closeAppForRelaunch(app).then(
    () => ({ kind: 'closed' }),
    (error: unknown) => ({ kind: 'failed', error }),
  );
  expect(await Promise.race([timerArmed.promise.then(() => 'timer armed'), closeWork])).toBe(
    'timer armed',
  );
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.runAllTimersAsync();
  const outcome = await closeWork;
  expect(outcome).toMatchObject({
    kind: 'failed',
    error: { cause: expect.any(AppCleanupIncompleteError) },
  });
  expect({ signalSends, handleSignals, spawns: spawns.mock.calls }).toEqual({
    signalSends: [],
    handleSignals: [],
    spawns: [],
  });
  expect(outcome).toMatchObject({
    kind: 'failed',
    error: {
      message: expect.stringContaining(hostErrors.map((error) => error.message).join('\n')),
    },
  });
});

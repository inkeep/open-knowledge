import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { backgroundWorkingDirectory } from './background-working-directory.ts';
import { openTarget, openTargetFailureMessage } from './open-target.ts';

interface SpawnCapture {
  command?: string;
  args?: readonly string[];
  options?: SpawnOptions;
}

function makeSpawn(
  capture: SpawnCapture,
  signal: { type: 'spawn' } | { type: 'error'; error: NodeJS.ErrnoException },
) {
  return ((command: string, args: readonly string[], options: SpawnOptions) => {
    capture.command = command;
    capture.args = args;
    capture.options = options;

    const child = new EventEmitter() as ChildProcess;
    child.unref = vi.fn(() => child);
    queueMicrotask(() =>
      child.emit(signal.type, signal.type === 'error' ? signal.error : undefined),
    );
    return child;
  }) as typeof import('node:child_process').spawn;
}

describe('openTarget', () => {
  test('macOS with a verified bundle path names it directly, not scheme resolution', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge://open?project=%2FUsers%2Fme%2Fnotes&doc=specs%2Flaunch';
    const desktopBundlePath = '/Applications/OpenKnowledge.app';

    const outcome = await openTarget(target, {
      platform: 'darwin',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('/usr/bin/open');
    expect(capture.args).toEqual(['-a', desktopBundlePath, target]);
  });

  test('macOS hands a Cloud deep link to the verified Cloud bundle', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge-cloud://open?file=%2FUsers%2Fme%2Fnotes%2Ftodo.md';
    const desktopBundlePath = '/Applications/OpenKnowledge Cloud.app';

    const outcome = await openTarget(target, {
      platform: 'darwin',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('/usr/bin/open');
    expect(capture.args).toEqual(['-a', desktopBundlePath, target]);
  });

  test('macOS hands a Beta deep link to the verified Beta bundle', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge-beta://open?file=%2FUsers%2Fme%2Fnotes%2Ftodo.md';
    const desktopBundlePath = '/Applications/OpenKnowledge Beta.app';

    const outcome = await openTarget(target, {
      platform: 'darwin',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('/usr/bin/open');
    expect(capture.args).toEqual(['-a', desktopBundlePath, target]);
  });

  test('macOS falls back to plain scheme resolution when no bundle path is given', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge://open?project=%2FUsers%2Fme%2Fnotes&doc=specs%2Flaunch';

    const outcome = await openTarget(target, {
      platform: 'darwin',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('/usr/bin/open');
    expect(capture.args).toEqual([target]);
  });

  test('macOS dispatches non-openknowledge URLs (browser fallback) through plain LaunchServices even with a bundle path', async () => {
    const capture: SpawnCapture = {};
    const target = 'http://localhost:5173/#/specs/launch';

    const outcome = await openTarget(target, {
      platform: 'darwin',
      desktopBundlePath: '/Applications/OpenKnowledge.app',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('/usr/bin/open');
    expect(capture.args).toEqual([target]);
  });

  test('Windows with a verified executable hands the deep link to it, not to scheme resolution', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge://open?project=C%3A%5CUsers%5Cme%5Cnotes&doc=specs%2Flaunch';
    const desktopBundlePath =
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe';

    const outcome = await openTarget(target, {
      platform: 'win32',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe(desktopBundlePath);
    expect(capture.args).toEqual([target]);
    expect(capture.options?.shell).toBe(false);
  });

  test('Windows starts the verified executable with its window shown, and launchers with a hidden console', async () => {
    const target = 'openknowledge://open?file=C%3A%5CUsers%5Cme%5Cnotes%5Ctodo.md';
    const desktopBundlePath =
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe';
    const app: SpawnCapture = {};
    const schemeLauncher: SpawnCapture = {};
    const browserLauncher: SpawnCapture = {};

    await openTarget(target, {
      platform: 'win32',
      desktopBundlePath,
      spawn: makeSpawn(app, { type: 'spawn' }),
    });
    await openTarget(target, {
      platform: 'win32',
      spawn: makeSpawn(schemeLauncher, { type: 'spawn' }),
    });
    await openTarget('http://localhost:5173/#/todo', {
      platform: 'win32',
      desktopBundlePath,
      spawn: makeSpawn(browserLauncher, { type: 'spawn' }),
    });

    expect(app.command).toBe(desktopBundlePath);
    expect(app.options?.windowsHide).toBe(false);
    expect(app.options?.detached).toBe(true);
    expect(app.options?.cwd).toBe(backgroundWorkingDirectory());
    expect(schemeLauncher.command).toBe('rundll32.exe');
    expect(schemeLauncher.options?.windowsHide).toBe(true);
    expect(browserLauncher.command).toBe('explorer.exe');
    expect(browserLauncher.options?.windowsHide).toBe(true);
  });

  test('Windows opens a folder through the file protocol handler with its window shown', async () => {
    const capture: SpawnCapture = {};
    const target = 'C:\\Users\\me\\OpenKnowledge\\Team\\notes';

    const outcome = await openTarget(target, {
      platform: 'win32',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('rundll32.exe');
    expect(capture.args).toEqual(['url.dll,FileProtocolHandler', target]);
    expect(capture.options?.windowsHide).toBe(false);
    expect(capture.options?.detached).toBe(true);
  });

  test('Windows hands a Cloud deep link to the verified Cloud executable', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge-cloud://open?file=C%3A%5CUsers%5Cme%5Cnotes%5Ctodo.md';
    const desktopBundlePath =
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';

    const outcome = await openTarget(target, {
      platform: 'win32',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe(desktopBundlePath);
    expect(capture.args).toEqual([target]);
  });

  test('Windows sends browser URLs through Explorer even with a verified executable', async () => {
    const capture: SpawnCapture = {};
    const target = 'http://localhost:5173/#/specs/launch';

    const outcome = await openTarget(target, {
      platform: 'win32',
      desktopBundlePath:
        'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('explorer.exe');
    expect(capture.args).toEqual([target]);
  });

  test('Windows with no executable falls back to scheme resolution, without cmd.exe parsing ampersands', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge://open?project=C%3A%5CUsers%5Cme%5Cnotes&doc=specs%2Flaunch';

    const outcome = await openTarget(target, {
      platform: 'win32',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('rundll32.exe');
    expect(capture.args).toEqual(['url.dll,FileProtocolHandler', target]);
    expect(capture.options?.shell).toBe(false);
  });

  test('Windows preserves browser URL fragments through Explorer', async () => {
    const capture: SpawnCapture = {};
    const target = 'http://localhost:5173/#/specs/launch?mode=source&line=12';

    const outcome = await openTarget(target, {
      platform: 'win32',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('explorer.exe');
    expect(capture.args).toEqual([target]);
    expect(capture.options?.shell).toBe(false);
  });

  test('Linux with a verified executable hands the deep link to it, not to xdg-open', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge://open?project=%2Fhome%2Fme%2Fnotes&doc=specs%2Flaunch';
    const desktopBundlePath = '/opt/OpenKnowledge/openknowledge';

    const outcome = await openTarget(target, {
      platform: 'linux',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe(desktopBundlePath);
    expect(capture.args).toEqual([target]);
    expect(capture.options?.shell).toBe(false);
  });

  test('Linux hands a Beta deep link to the verified Beta executable', async () => {
    const capture: SpawnCapture = {};
    const target = 'openknowledge-beta://open?file=%2Fhome%2Fme%2Fnotes%2Ftodo.md';
    const desktopBundlePath = '/opt/OpenKnowledge Beta/openknowledge-beta';

    const outcome = await openTarget(target, {
      platform: 'linux',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe(desktopBundlePath);
    expect(capture.args).toEqual([target]);
  });

  test('Linux sends browser URLs through xdg-open even with a verified executable', async () => {
    const capture: SpawnCapture = {};
    const target = 'http://localhost:5173/#/specs/launch';

    const outcome = await openTarget(target, {
      platform: 'linux',
      desktopBundlePath: '/opt/OpenKnowledge/openknowledge',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('xdg-open');
    expect(capture.args).toEqual([target]);
  });

  test('the dispatched executable does not inherit ELECTRON_RUN_AS_NODE from a bundled CLI', async () => {
    const capture: SpawnCapture = {};

    await openTarget('openknowledge://open?file=%2Fhome%2Fme%2Fnotes%2Ftodo.md', {
      platform: 'linux',
      desktopBundlePath: '/opt/OpenKnowledge/openknowledge',
      env: { ELECTRON_RUN_AS_NODE: '1', DISPLAY: ':0' },
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(capture.options?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(capture.options?.env?.DISPLAY).toBe(':0');
  });

  test('Linux dispatches through xdg-open', async () => {
    const capture: SpawnCapture = {};
    const target = 'https://localhost:5173/#/specs/foo';

    const outcome = await openTarget(target, {
      platform: 'linux',
      spawn: makeSpawn(capture, { type: 'spawn' }),
    });

    expect(outcome).toEqual({ ok: true });
    expect(capture.command).toBe('xdg-open');
    expect(capture.args).toEqual([target]);
  });

  test('launcher spawn failures return a non-success outcome', async () => {
    const error = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' });

    const outcome = await openTarget('https://localhost:5173', {
      platform: 'linux',
      spawn: makeSpawn({}, { type: 'error', error }),
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-installed', launcher: 'xdg-open' });
  });

  test('a failed hand-off to a verified executable names that executable', async () => {
    const capture: SpawnCapture = {};
    const desktopBundlePath = '/opt/OpenKnowledge/openknowledge';
    const error = Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });

    const outcome = await openTarget('openknowledge://open?file=%2Fhome%2Fme%2Fnotes%2Ftodo.md', {
      platform: 'linux',
      desktopBundlePath,
      spawn: makeSpawn(capture, { type: 'error', error }),
    });

    expect(capture.command).toBe(desktopBundlePath);
    expect(outcome).toEqual({ ok: false, reason: 'not-installed', launcher: desktopBundlePath });
    if (outcome.ok) throw new Error('expected a failed hand-off');
    expect(openTargetFailureMessage(outcome)).toBe(
      `${desktopBundlePath} is not installed or cannot be executed`,
    );
  });
});

test('default deep-link launch remains spawn-accepted without advancing any deadline', async () => {
  vi.useFakeTimers();
  try {
    expect(
      await openTarget('openknowledge://open?file=note.md', {
        platform: 'linux',
        spawn: makeSpawn({}, { type: 'spawn' }),
      }),
    ).toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test.each([3, 4])('the native launcher exit code %i survives error formatting', (exitCode) => {
  expect(
    openTargetFailureMessage({
      ok: false,
      reason: 'launcher-exit',
      exitCode,
      signal: null,
      launcher: 'xdg-open',
    }),
  ).toBe(`xdg-open exited with code ${exitCode}`);
});

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  backgroundHostPaths,
  confirmGatewayOwner,
  HOST_STOP_WAIT_MS,
  isProcessAlive,
  type ProcessHolds,
  ProcessHoldsSchema,
  type ProcessLifetime,
  ProcessLifetimeSchema,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import type { ElectronApplication, Page } from '@playwright/test';
import { smokeDesktopProduct, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostForHome } from './_helpers/background-host-cleanup';
import { nextMainWindow } from './_helpers/brain-window';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  desktopLaunchOptionsInHome,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { readBootLogLines, waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const PACKAGED_TARGET = resolveDesktopTarget({ requirePackaged: true });
const DARWIN = process.platform === 'darwin';
const WINDOWS = process.platform === 'win32';
const LAST_WINDOW_EVENT = '"event":"lifecycle.all-windows-closed"';

interface LastWindowDecision {
  readonly action: unknown;
  readonly sessionEnding: unknown;
  readonly showIcon: unknown;
}

function lastWindowDecisions(home: string): LastWindowDecision[] {
  return readBootLogLines(home)
    .filter((line) => line.includes(LAST_WINDOW_EVENT))
    .map((line) => {
      const { action, sessionEnding, showIcon } = JSON.parse(
        line.slice(line.indexOf('{')),
      ) as LastWindowDecision;
      return { action, sessionEnding, showIcon };
    });
}

function seedShowIcon(home: string, showIcon: boolean, target = TARGET): void {
  const settingsPath = join(smokeUserHomeDir(home, target), 'settings.yml');
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, `background:\n  showIcon: ${showIcon}\n`);
}

function launchOptionsFor(home: string, target = TARGET) {
  return desktopLaunchOptions({
    target,
    args: [`--user-data-dir=${userDataDirFor(home)}`],
    env: { OK_DESKTOP_E2E_SMOKE: '1' },
  });
}

async function launchInFreshHome(
  prefix: string,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  showIcon: boolean,
  target = TARGET,
): Promise<{ app: ElectronApplication; home: string }> {
  const home = mkdtempSync(join(tmpdir(), prefix));
  seedShowIcon(home, showIcon, target);
  const app = await launchDesktopInHome(home, launchOptionsFor(home, target));
  captureStderrFor(app, { home, cleanupDirs: [home] });
  return { app, home };
}

async function launchAgainOnProfile(home: string): Promise<void> {
  const options = launchOptionsFor(home);
  const executable =
    options.executablePath ?? (createRequire(import.meta.url)('electron') as string);
  const second = spawn(executable, options.args, {
    env: desktopLaunchOptionsInHome(home, options).env,
    stdio: 'ignore',
  });
  let ended: { readonly code: number | null } | { readonly error: string } | undefined;
  second.once('exit', (code) => {
    ended = { code };
  });
  second.once('error', (error) => {
    ended = { error: error.message };
  });
  try {
    await expect
      .poll(() => ended, {
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
        message: 'the second launch neither handed over nor ended',
      })
      .toBeDefined();
  } finally {
    if (second.exitCode === null && second.signalCode === null) second.kill();
  }
  expect(ended).toEqual({ code: 0 });
}

async function closeShownWindow(app: ElectronApplication, page: Page): Promise<void> {
  const nativeWindow = await app.browserWindow(page);
  await expect
    .poll(() => nativeWindow.evaluate((win: Electron.BrowserWindow) => win.isVisible()), {
      timeout: 15_000,
      message: 'main never showed the window, so no person could have closed it',
    })
    .toBe(true);
  await nativeWindow.evaluate((win: Electron.BrowserWindow) => win.close());
}

interface HeldProcess {
  readonly pid: number;
  readonly holds: ProcessHolds;
  readonly lifetime: ProcessLifetime;
}

async function processHeldBy(home: string, target = TARGET): Promise<HeldProcess | null> {
  const owner = await confirmGatewayOwner(backgroundHostPaths(smokeDesktopProduct(target), home), {
    client: 'cli',
    version: 'smoke',
    lock: { assess: assessLockHolder, holds: verdictHoldsLock },
  });
  if (owner === null) return null;
  try {
    const status = (await owner.control.request('status')) as {
      readonly holds: unknown;
      readonly lifetime: unknown;
    };
    return {
      pid: owner.discovery.pid,
      holds: ProcessHoldsSchema.parse(status.holds),
      lifetime: ProcessLifetimeSchema.parse(status.lifetime),
    };
  } finally {
    owner.control.close();
  }
}

function appsWithProfilesIn(home: string): number[] {
  const configRoot = join(home, '.config');
  if (!existsSync(configRoot)) return [];
  return readdirSync(configRoot).flatMap((name) => {
    const lock = join(configRoot, name, 'SingletonLock');
    let target: string;
    try {
      target = readlinkSync(lock);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
    const pid = Number(target.slice(target.lastIndexOf('-') + 1));
    return Number.isInteger(pid) && pid > 0 && isProcessAlive(pid) ? [pid] : [];
  });
}

async function openWindowCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
}

test.describe('When the last main window closes', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('on macOS the app keeps running, and the Dock opens a main window again', async ({
    captureStderrFor,
  }) => {
    test.skip(!DARWIN, 'The Dock reopen is the macOS branch of the last-window rule.');
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { app, home } = await launchInFreshHome('ok-last-window-macos-', captureStderrFor, true);
    const main = await waitForWindowByMode(app, 'main');

    await closeShownWindow(app, main);
    await expect
      .poll(() => lastWindowDecisions(home), { timeout: 15_000 })
      .toMatchObject([{ action: 'stay', sessionEnding: false }]);
    expect(await openWindowCount(app)).toBe(0);

    await nextMainWindow(app, () =>
      app.evaluate(({ app: electronApp }) => {
        electronApp.emit('activate');
      }),
    );
  });

  test.describe('on Windows and Linux', () => {
    test.skip(DARWIN, 'macOS keeps running with no windows; the Dock opens a new window.');

    test('with the icon off, the app ends', async ({ captureStderrFor }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const { app, home } = await launchInFreshHome(
        'ok-last-window-hidden-',
        captureStderrFor,
        false,
      );
      const main = await waitForWindowByMode(app, 'main');
      let ended = false;
      app.once('close', () => {
        ended = true;
      });

      await closeShownWindow(app, main);
      await expect
        .poll(() => ended, { timeout: DEFAULT_LAUNCH_TIMEOUT_MS, message: 'the app kept running' })
        .toBe(true);
      expect(lastWindowDecisions(home)).toEqual([
        { action: 'quit', sessionEnding: false, showIcon: false },
      ]);
    });

    test('with the icon on, the app keeps running and a second launch opens a main window', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const { app, home } = await launchInFreshHome(
        'ok-last-window-shown-',
        captureStderrFor,
        true,
      );
      const main = await waitForWindowByMode(app, 'main');

      await closeShownWindow(app, main);
      await expect
        .poll(() => lastWindowDecisions(home), { timeout: 15_000 })
        .toEqual([{ action: 'stay', sessionEnding: false, showIcon: true }]);
      expect(await openWindowCount(app)).toBe(0);

      await nextMainWindow(app, () => launchAgainOnProfile(home));
    });

    test('on Linux with no system tray, a start in the background opens a main window', async () => {
      test.skip(!PACKAGED_TARGET.exists, PACKAGED_TARGET.missingReason);
      test.skip(
        WINDOWS,
        "Windows always has a system tray. Removing this skip means raising desktop-smoke-converged's Windows floor from 13 to 14 in the same change.",
      );
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const home = mkdtempSync(join(tmpdir(), 'ok-no-tray-'));
      seedShowIcon(home, true, PACKAGED_TARGET);
      const options = launchOptionsFor(home, PACKAGED_TARGET);
      const executable =
        options.executablePath ?? (createRequire(import.meta.url)('electron') as string);
      const env = desktopLaunchOptionsInHome(home, options).env;
      const tray = spawn(executable, [...(options.args ?? []), '--background'], {
        env,
        stdio: 'ignore',
      });
      const shown = () => readBootLogLines(home).some((line) => line.includes('"windowShown"'));
      try {
        await expect
          .poll(
            () =>
              readBootLogLines(home).some((line) =>
                line.includes('no system tray is present, so the tray opens the app window'),
              ),
            { timeout: DEFAULT_LAUNCH_TIMEOUT_MS, message: 'the tray never found it had no tray' },
          )
          .toBe(true);
        await expect
          .poll(shown, {
            timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
            message: 'the app the tray opened never showed a main window',
          })
          .toBe(true);
      } finally {
        try {
          await stopBackgroundHostForHome(home, HOST_STOP_WAIT_MS, 'quit');
          await expect
            .poll(() => appsWithProfilesIn(home), {
              timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
              message: 'the app the tray opened kept running after the Quit',
            })
            .toEqual([]);
        } finally {
          if (tray.exitCode === null && tray.signalCode === null) tray.kill();
          await new Promise((resolve) =>
            tray.exitCode === null && tray.signalCode === null
              ? tray.once('exit', resolve)
              : resolve(null),
          );
          rmSync(home, { recursive: true, force: true });
        }
      }
    });

    test('with the icon on, quitting the app leaves the process running past its first wait, held by the tray-only program', async ({
      captureStderrFor,
    }) => {
      test.skip(!PACKAGED_TARGET.exists, PACKAGED_TARGET.missingReason);
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const { app, home } = await launchInFreshHome(
        'ok-last-window-quit-',
        captureStderrFor,
        true,
        PACKAGED_TARGET,
      );
      await waitForWindowByMode(app, 'main');
      const started: { pid?: number } = {};
      await expect
        .poll(
          async () => {
            const held = await processHeldBy(home, PACKAGED_TARGET);
            started.pid = held?.pid;
            return {
              heldByTheIcon: held?.holds.some((hold) => hold.kind === 'icon') ?? false,
              firstWaitOver: held?.lifetime.state === 'serving' && held.lifetime.waitEndsInMs === 0,
            };
          },
          {
            timeout: 60_000,
            message:
              'the process the app started was never held by the tray-only program with its first wait run out while the app still ran',
          },
        )
        .toEqual({ heldByTheIcon: true, firstWaitOver: true });
      let ended = false;
      app.once('close', () => {
        ended = true;
      });

      await app.evaluate(({ app: electronApp }) => electronApp.quit());
      await expect
        .poll(() => ended, { timeout: DEFAULT_LAUNCH_TIMEOUT_MS, message: 'the app did not quit' })
        .toBe(true);
      await expect
        .poll(() => processHeldBy(home, PACKAGED_TARGET), {
          timeout: 60_000,
          message: 'the process did not stay past its first wait under the tray-only program',
        })
        .toEqual({
          pid: started.pid,
          holds: [{ kind: 'icon', count: 1 }],
          lifetime: { state: 'serving', waitEndsInMs: 0 },
        });
    });
  });
});

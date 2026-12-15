import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { createSlidevPlugin } from '../../src/main/cloud/slidev-plugin';
import { slidevPluginFiles } from '../../src/main/cloud/slidev-toolchain';
import { smokeUserHomeDir } from './_helpers/app-product';
import { openFolderInWindow, openNewMainWindow } from './_helpers/brain-window';
import { captureAppProcess, closeAppBounded } from './_helpers/electron-cleanup';
import {
  desktopLaunchOptions,
  resolveDesktopTarget,
  UNPACKAGED_MAIN_ENTRY,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { BOOT_LOG_CAP_MS, waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  homeEnv,
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expectSettledReading } from './_helpers/settled-reading';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const DECK = storedDocumentPath('slides.md');

async function seedOfflinePlugin(home: string): Promise<void> {
  const root = join(smokeUserHomeDir(home, TARGET), 'plugins', 'slidev');
  const files = slidevPluginFiles({
    isPackaged: false,
    mainDir: dirname(UNPACKAGED_MAIN_ENTRY),
    resourcesPath: '',
  });
  const plugin = createSlidevPlugin({
    root,
    manifest: files.manifest,
    verifier: { executable: process.execPath, script: files.verifyScript },
    runtimeSupported: () => false,
    ensureRuntime: async () => {
      throw new Error('The smoke uses the workspace compiler');
    },
    runtimeDownloadMB: async () => 0,
  });
  await mkdir(root, { recursive: true });
  await writeFile(`${await plugin.payloadRoot()}.failed`, 'network\n');
}

function seedDeckFolder(): { tmpHome: string; projectDir: string; marker: string } {
  const tmpHome = mkdtempSync(join(tmpdir(), 'ok-slidev-readiness-home-'));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-slidev-readiness-project-')));
  const marker = `Deck ${randomUUID().slice(0, 8)}`;
  writeFileSync(join(brainDir, DECK), `---\nslides: true\n---\n\n# ${marker}\n`);
  return { tmpHome, projectDir: brainDir, marker };
}

function launchOnBrainFolder(tmpHome: string, brainDir: string): Promise<ElectronApplication> {
  return launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      timeout: 30_000,
      env: pickedFoldersEnv(brainDir),
    }),
  );
}

async function waitForMainWithDeviceEndpoint(app: ElectronApplication): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await expectSettledReading(
    () => page.evaluate(() => window.okDesktop?.shellWindow?.localEndpoint.current().state),
    (state) =>
      expect(state, 'the device settings endpoint never became available').toBe('available'),
    { reading: 'local endpoint state', of: 'the main window', timeout: BOOT_LOG_CAP_MS },
  );
  return page;
}

async function closeElectronAppBounded(app: ElectronApplication): Promise<void> {
  const proc = captureAppProcess(app);
  void app.close().catch(() => undefined);
  await closeAppBounded(proc, { gracefulMs: 5_000 }).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[slidev-render-readiness] cleanup incomplete, fixture teardown reports it: ${reason}`,
    );
  });
}

test.describe('Slidev renderer readiness smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('turning on Slidev in Plugins updates another open main window', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = mkdtempSync(join(tmpdir(), 'ok-slidev-settings-'));
    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        localHostSandbox: true,
        env: homeEnv(home),
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    try {
      const first = await waitForMainWithDeviceEndpoint(app);
      const second = await openNewMainWindow(app, first);
      const plugins = `${APP_SHELL_ORIGIN}/~/account/plugins`;
      for (const page of [first, second]) {
        await page.goto(plugins);
        const toggle = page.getByRole('switch', { name: /^Slidev/ });
        await expect(toggle).toBeVisible();
        await expect(toggle).not.toBeChecked();
      }
      await first.getByRole('switch', { name: /^Slidev/ }).click();
      await expect(second.getByRole('switch', { name: /^Slidev/ })).toBeChecked();
    } finally {
      await closeElectronAppBounded(app);
    }
  });

  test('a local brain deck presents through the managed Slidev and shows once its slide renders', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { tmpHome, projectDir: brainDir, marker } = seedDeckFolder();
    await seedOfflinePlugin(tmpHome);
    const app = await launchOnBrainFolder(tmpHome, brainDir);
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });
    try {
      const mainWindow = await waitForMainWithDeviceEndpoint(app);
      const settings = await openNewMainWindow(app, mainWindow);
      await settings.goto(`${APP_SHELL_ORIGIN}/~/account/plugins`);
      const toggle = settings.getByRole('switch', { name: /^Slidev/ });
      await expect(toggle).not.toBeChecked();
      await toggle.click();
      await expect(toggle).toBeChecked();
      await openFolderInWindow(mainWindow, brainDir, DECK);
      await expect(mainWindow.getByTestId('slide-deck-editor')).toBeVisible({ timeout: 60_000 });

      const presentation = app.waitForEvent('window', { timeout: 60_000 });
      await mainWindow.getByTestId('slides-toolbar-action').click();
      const slides = await presentation;
      await expect(slides.getByText(marker)).toBeVisible({ timeout: 300_000 });
      const deckOrigin = new URL(slides.url()).origin;
      expect(deckOrigin).not.toBe(APP_SHELL_ORIGIN);
      await expect
        .poll(
          () =>
            app.evaluate(
              ({ BrowserWindow }, origin) =>
                BrowserWindow.getAllWindows()
                  .filter((window) => window.webContents.getURL().startsWith(origin))
                  .map((window) => window.isVisible()),
              deckOrigin,
            ),
          { timeout: 20_000, message: 'the rendered deck window did not become visible' },
        )
        .toEqual([true]);
      if (process.platform === 'linux') {
        await test.step('Ctrl+W closes the focused Slides window on Linux', async () => {
          const target = await app.browserWindow(slides);
          const observed = await target.evaluateHandle((window: Electron.BrowserWindow) => {
            const inputs: Electron.Input[] = [];
            const lifecycle: string[] = [];
            window.webContents.on('before-input-event', (_event, input) => inputs.push(input));
            window.on('close', () => lifecycle.push('close'));
            window.on('closed', () => lifecycle.push('closed'));
            window.show();
            window.focus();
            return { inputs, lifecycle };
          });
          await expect
            .poll(() => target.evaluate((window: Electron.BrowserWindow) => window.isFocused()))
            .toBe(true);
          const subject = await target.evaluate((window: Electron.BrowserWindow) => ({
            pid: process.pid,
            versions: process.versions,
            windowId: window.id,
            webContentsId: window.webContents.id,
            url: window.webContents.getURL(),
            nativeWindowHandle: window.getNativeWindowHandle().toString('hex'),
            visible: window.isVisible(),
            focused: window.isFocused(),
          }));
          expect(subject).toMatchObject({ visible: true, focused: true });
          const rendererKeys = await slides.evaluateHandle(() => {
            const keys: { key: string; trusted: boolean }[] = [];
            document.addEventListener('keydown', (event) => {
              keys.push({ key: event.key, trusted: event.isTrusted });
            });
            return keys;
          });
          const input = await slides.context().newCDPSession(slides);
          await expect(
            input.send('Target.attachToTarget', {
              targetId: 'absent-slides-shortcut-target',
              flatten: true,
            }),
          ).rejects.toThrow();
          const harmlessKey = {
            key: 'F8',
            code: 'F8',
            windowsVirtualKeyCode: 119,
            nativeVirtualKeyCode: 119,
          };
          await input.send('Input.dispatchKeyEvent', { ...harmlessKey, type: 'rawKeyDown' });
          await input.send('Input.dispatchKeyEvent', { ...harmlessKey, type: 'keyUp' });
          await expect
            .poll(() => rendererKeys.jsonValue())
            .toContainEqual({ key: 'F8', trusted: true });
          await expect
            .poll(() => observed.evaluate((record) => record.inputs))
            .toContainEqual(expect.objectContaining({ key: 'F8', type: 'keyDown' }));
          await expect
            .poll(() => target.evaluate((window: Electron.BrowserWindow) => window.isFocused()))
            .toBe(true);
          await test.info().attach('focused-slides', {
            body: await slides.screenshot(),
            contentType: 'image/png',
          });
          const shortcut = {
            key: 'w',
            code: 'KeyW',
            windowsVirtualKeyCode: 87,
            nativeVirtualKeyCode: 87,
            modifiers: 2,
            text: 'w',
            unmodifiedText: 'w',
          };
          const delivery = await Promise.allSettled([
            (async () => {
              await input.send('Input.dispatchKeyEvent', { ...shortcut, type: 'rawKeyDown' });
              await input.send('Input.dispatchKeyEvent', { ...shortcut, type: 'keyUp' });
            })(),
          ]);
          try {
            const deliveryContext = delivery
              .map((result) =>
                result.status === 'rejected'
                  ? `${result.status}: ${String(result.reason)}`
                  : result.status,
              )
              .join(', ');
            await expect
              .poll(() => observed.evaluate((record) => record.inputs), {
                message: `Ctrl+W reaches the focused Slides window on Linux; delivery context: ${deliveryContext}`,
              })
              .toContainEqual(
                expect.objectContaining({ key: 'w', type: 'keyDown', control: true }),
              );
            await expect
              .poll(() => slides.isClosed(), {
                message: `Ctrl+W closes the focused Slides window on Linux; delivery context: ${deliveryContext}`,
              })
              .toBe(true);
          } finally {
            await test.info().attach('slides-shortcut-observation', {
              body: JSON.stringify({
                subject,
                shortcut,
                delivery: delivery.map((result) =>
                  result.status === 'rejected'
                    ? { status: result.status, reason: String(result.reason) }
                    : { status: result.status },
                ),
                observed: await observed.jsonValue(),
                closed: slides.isClosed(),
              }),
              contentType: 'application/json',
            });
            if (!slides.isClosed()) await input.detach();
          }
        });
      }
    } finally {
      await closeElectronAppBounded(app);
    }
  });
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  LOCAL_BRAINS_PATH,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LocalBrainsSchema,
} from '@inkeep/openknowledge-core/local-api';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import {
  sendNativeWindowsCtrlW,
  windowsInteractiveSession,
} from '../support/windows-native-shortcut.test-helper.ts';
import {
  APP_WINDOW_FOCUS_BOUND_MS,
  clickAppMenuItem,
  focusAppWindow,
  focusWindowInMain,
} from './_helpers/app-menu';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { openFolderInWindow, openNewMainWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  reportedWorkingDirectory,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';
import {
  openBareTerminalTab,
  terminalTabById,
  terminalTabIds,
  terminalTabs,
} from './_helpers/terminal-tabs.test-helper';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seed(prefix: string): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-termwin-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-termwin-${prefix}-proj-`)));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  seedTerminalShellProfiles(tmpHome, { posixRestrictPath: true });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir: brainDir };
}

async function launchApp(s: Seed): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...process.env,
        ...terminalSmokeEnvironment(s.tmpHome, { restrictPath: true }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        ...pickedFoldersEnv(s.projectDir),
      },
    }),
  );
}

async function showBrain(app: ElectronApplication, s: Seed): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));
  return page;
}

async function findTerminalWindow(app: ElectronApplication): Promise<Page> {
  return waitForWindowByMode(app, 'terminal', { liveness: 'none' });
}

async function waitForRendererResponsive(page: Page): Promise<void> {
  await expect(async () => {
    for (let probe = 0; probe < 3; probe += 1) {
      const startedAt = Date.now();
      await page.evaluate(() => performance.now());
      expect(Date.now() - startedAt).toBeLessThan(100);
    }
  }).toPass({ timeout: 15_000, intervals: [250] });
}

async function clickNewTerminalWindow(app: ElectronApplication, source: Page): Promise<void> {
  await clickAppMenuItem(app, source, { label: 'New Terminal Window', accelerator: null });
}

async function canOpenTerminalWindowFrom(page: Page): Promise<boolean | undefined> {
  return page.evaluate(async () => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    const snapshot = await menu.dispatch({ kind: 'query' });
    return snapshot?.canOpenTerminalWindow;
  });
}

async function readRecordedVisit(page: Page, brainId: string) {
  const list: unknown = await page.evaluate(
    async ({ path, header }) => {
      const local = window.okDesktop?.shellWindow?.localEndpoint.current();
      if (local?.state !== 'available') throw new Error('The device list endpoint is unavailable.');
      const response = await fetch(new URL(path, local.endpoint.origin), {
        headers: { [header]: local.endpoint.capability },
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`The device list answered ${response.status}.`);
      return response.json();
    },
    { path: LOCAL_BRAINS_PATH, header: LOCAL_ENDPOINT_CAPABILITY_HEADER },
  );
  return LocalBrainsSchema.parse(list).items.find((brain) => brain.id === brainId)?.lastOpenedAt;
}

async function dispatchNewTerminalWindow(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'command', command: 'new-terminal-window' });
  });
}

async function menuItemsEnabled(app: ElectronApplication, windowId: number, labels: string[]) {
  if ((await app.evaluate(focusWindowInMain, windowId)) !== 'focused') return null;
  return app.evaluate(
    ({ BrowserWindow, Menu }, { windowId, labels }) => {
      if (BrowserWindow.getFocusedWindow()?.id !== windowId) return null;
      const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []);
      return labels.map((label) => items?.find((item) => item.label === label)?.enabled ?? null);
    },
    { windowId, labels },
  );
}

async function terminalWindowCount(app: ElectronApplication): Promise<number> {
  let count = 0;
  for (const p of app.windows()) {
    const kind = await p.evaluate(() => window.okDesktop?.windowKind).catch(() => undefined);
    if (kind === 'terminal') count += 1;
  }
  return count;
}

async function readTerminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sec = document.querySelector('section[aria-label="Terminal"]');
    const a11y = sec?.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = sec?.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function typeInTerminal(page: Page, text: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"] .xterm').first().click();
  await page.keyboard.type(text);
}

type AppMenuTarget =
  | { label: 'New Terminal'; accelerator: null; action: 'new-terminal' }
  | { label: 'Kill Terminal'; accelerator: null; action: 'kill-terminal' }
  | { label: null; accelerator: 'CmdOrCtrl+W'; action: 'close-active-tab-or-window' };

const NEW_TERMINAL: AppMenuTarget = {
  label: 'New Terminal',
  accelerator: null,
  action: 'new-terminal',
};
const KILL_TERMINAL: AppMenuTarget = {
  label: 'Kill Terminal',
  accelerator: null,
  action: 'kill-terminal',
};
const CLOSE_TAB: AppMenuTarget = {
  label: null,
  accelerator: 'CmdOrCtrl+W',
  action: 'close-active-tab-or-window',
};

async function clickAppMenuItemFor(
  app: ElectronApplication,
  page: Page,
  target: AppMenuTarget,
): Promise<void> {
  if (process.platform !== 'darwin') {
    await page.evaluate(async (action) => {
      const menu = window.okDesktop?.menu;
      if (!menu) throw new Error('renderer menu bridge is unavailable');
      await menu.dispatch({ kind: 'menu-action', action });
    }, target.action);
    return;
  }
  await clickAppMenuItem(app, page, target);
}

async function expectRunningShells(page: Page, count: number): Promise<void> {
  await expect(terminalTabs(page)).toHaveCount(count, { timeout: 15_000 });
  await expect(page.locator('[data-terminal-status="running"]')).toHaveCount(count, {
    timeout: 25_000,
  });
}

const cleanup = new Set<string>();
function track(...paths: string[]): void {
  for (const path of paths) cleanup.add(path);
}

function registerAppCleanup(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  app: ElectronApplication,
  s: Seed,
): void {
  captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
  cleanup.delete(s.tmpHome);
  cleanup.delete(s.projectDir);
}

test.describe('Standalone terminal window — live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const targets = [...cleanup];
    cleanup.clear();
    await stopBackgroundHostsBeforeRemoving(targets);
    for (const target of targets) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {}
    }
  });

  test('New Terminal Window opens a window with a live shell at the project root; close-last closes it', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('open-close');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const editor = await showBrain(app, s);
    await waitForRendererResponsive(editor);

    await clickNewTerminalWindow(app, editor);
    const term = await findTerminalWindow(app);

    await expect(term.locator('[data-terminal-status]').first()).toHaveAttribute(
      'data-terminal-status',
      'running',
      { timeout: 25_000 },
    );
    await expect(term.getByRole('tab')).toHaveCount(1);
    await waitForShellReady(
      () => readTerminalText(term),
      (command) => typeInTerminal(term, `${command}\r`),
    );

    await typeInTerminal(term, `${SHELL_COMMANDS.workingDirectory('WINDOW_CWD')}\r`);
    const tail = basename(s.projectDir);
    await expect(async () => {
      const text = await readTerminalText(term);
      expect(reportedWorkingDirectory('WINDOW_CWD', text), text).toEqual(
        expect.stringContaining(tail),
      );
    }).toPass({ timeout: 15_000 });

    await term.getByRole('button', { name: /^Close / }).click();
    await expect.poll(() => terminalWindowCount(app), { timeout: 15_000 }).toBe(0);
  });

  test("the drawn menu bar's New Terminal Window request opens a terminal for the sending window's project, not the focused window's", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('drawn-bar');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const editor = await waitForWindowByMode(app, 'main');
    const { brainId } = await openFolderInWindow(
      editor,
      s.projectDir,
      storedDocumentPath('start.md'),
    );
    await expect
      .poll(
        async () => ({
          visit: await readRecordedVisit(editor, brainId),
          capability: await canOpenTerminalWindowFrom(editor),
        }),
        {
          timeout: 15_000,
          message: "the device list records the editor's visit before opening a new window",
        },
      )
      .toEqual({ visit: expect.any(String), capability: true });

    const blank = await openNewMainWindow(app, editor);
    await expect
      .poll(() => new URL(blank.url()).pathname, {
        timeout: 20_000,
        message: 'a new window lands on the brain this computer opened last',
      })
      .toBe(`/this-device/${brainId}/`);
    await blank.goto(new URL('/this-device/', blank.url()).toString(), {
      waitUntil: 'commit',
    });
    await expect
      .poll(
        async () => ({
          route: new URL(blank.url()).pathname,
          capability: await canOpenTerminalWindowFrom(blank),
        }),
        {
          timeout: 20_000,
          message: 'the new window reaches Home and can open a terminal before menu dispatch',
        },
      )
      .toEqual({ route: '/this-device/', capability: true });

    expect(await terminalWindowCount(app)).toBe(0);
    const blankWindow = await app.browserWindow(blank);
    const blankId = await blankWindow.evaluate((win: Electron.BrowserWindow) => win.id);
    await expect
      .poll(() => app.evaluate(focusWindowInMain, blankId), {
        timeout: APP_WINDOW_FOCUS_BOUND_MS,
        message: `window ${blankId} takes native focus before menu dispatch`,
      })
      .toBe('focused');
    await expect
      .poll(() => menuItemsEnabled(app, blankId, ['Show Terminal', 'Move Terminal to right']), {
        timeout: 20_000,
        message: `main builds Home's View menu for window ${blankId} before menu dispatch`,
      })
      .toEqual([true, false]);

    await dispatchNewTerminalWindow(editor);
    await expect.poll(() => terminalWindowCount(app), { timeout: 20_000 }).toBe(1);
    const term = await findTerminalWindow(app);

    await waitForShellReady(
      () => readTerminalText(term),
      (command) => typeInTerminal(term, `${command}\r`),
    );
    await typeInTerminal(term, `${SHELL_COMMANDS.workingDirectory('BAR_WINDOW_CWD')}\r`);
    const tail = basename(s.projectDir);
    await expect(async () => {
      const text = await readTerminalText(term);
      expect(reportedWorkingDirectory('BAR_WINDOW_CWD', text), text).toEqual(
        expect.stringContaining(tail),
      );
    }).toPass({ timeout: 15_000 });
  });

  test('a terminal window adds, switches and closes its own tabs from its tab bar, the keyboard and the app menu', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('own-tabs');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const editor = await showBrain(app, s);
    await waitForRendererResponsive(editor);

    await clickNewTerminalWindow(app, editor);
    const term = await findTerminalWindow(app);
    await expectRunningShells(term, 1);
    const termId = await focusAppWindow(app, term);
    await expect
      .poll(() =>
        menuItemsEnabled(app, termId, ['Show Terminal', 'Move Terminal to right', 'New Terminal']),
      )
      .toEqual([false, false, true]);
    const [firstId] = await terminalTabIds(term);
    if (firstId === undefined) throw new Error('the terminal window has no first tab');

    const secondId = await openBareTerminalTab(term, () => expectRunningShells(term, 2));

    await term.keyboard.press('ControlOrMeta+1');
    await expect(terminalTabById(term, firstId)).toHaveAttribute('aria-selected', 'true');
    await term.keyboard.press('ControlOrMeta+2');
    await expect(terminalTabById(term, secondId)).toHaveAttribute('aria-selected', 'true');
    await term.keyboard.press('Control+Meta+1');
    await term.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    await expect(terminalTabById(term, secondId)).toHaveAttribute('aria-selected', 'true');

    await clickAppMenuItemFor(app, term, NEW_TERMINAL);
    await expectRunningShells(term, 3);
    await expect(terminalTabs(editor)).toHaveCount(0);

    await clickAppMenuItemFor(app, term, KILL_TERMINAL);
    await expectRunningShells(term, 2);

    await clickAppMenuItemFor(app, term, CLOSE_TAB);
    await expectRunningShells(term, 1);
    expect(await terminalWindowCount(app)).toBe(1);

    await clickAppMenuItemFor(app, term, CLOSE_TAB).catch((error: unknown) => {
      if (!term.isClosed()) throw error;
    });
    await expect.poll(() => terminalWindowCount(app), { timeout: 15_000 }).toBe(0);
    expect(app.windows()).toContain(editor);
  });

  test('opening New Terminal Window twice yields two independent terminal windows', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('multi');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const editor = await showBrain(app, s);
    await waitForRendererResponsive(editor);

    await clickNewTerminalWindow(app, editor);
    await findTerminalWindow(app);
    await clickNewTerminalWindow(app, editor);

    await expect.poll(() => terminalWindowCount(app), { timeout: 20_000 }).toBe(2);
  });

  test.describe('Native project-tab shortcut', () => {
    test.skip(
      WINDOWS && !windowsInteractiveSession(),
      'Native Windows shortcut input needs an interactive user session, and this runner has none.',
    );
    for (const context of ['after Find dismissal', 'with a folder active']) {
      test(`the close-tab shortcut closes one project tab ${context}`, async ({
        captureStderrFor,
      }) => {
        test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
        const shortcutDeadlineAt = performance.now() + test.info().timeout;
        const s = seed('close-project-tab');
        track(s.tmpHome, s.projectDir);
        writeFileSync(join(s.projectDir, 'second.md'), '# Second\n\nSecond document.\n');
        writeFileSync(join(s.projectDir, 'third.md'), '# Third\n\nThird document.\n');
        mkdirSync(join(s.projectDir, 'folder'));
        writeFileSync(join(s.projectDir, 'folder', 'inside.md'), '# Inside\n');
        const app = await launchApp(s);
        registerAppCleanup(captureStderrFor, app, s);
        const editor = await showBrain(app, s);
        await expect(
          editor.getByRole('button', { name: 'Close start.md', exact: true }),
        ).toBeVisible();
        const sidebar = editor.getByRole('navigation', { name: 'File sidebar' });
        await sidebar.getByRole('treeitem', { name: 'second.md', exact: true }).dblclick();
        await expect(
          editor.getByRole('button', { name: 'Close second.md', exact: true }),
        ).toBeVisible();
        if (context === 'with a folder active') {
          await sidebar.getByRole('treeitem', { name: 'folder', exact: true }).dblclick();
          await expect(
            editor.getByRole('button', { name: 'Close folder/', exact: true }),
          ).toBeVisible();
        } else {
          await sidebar.getByRole('treeitem', { name: 'third.md', exact: true }).dblclick();
          await expect(
            editor.getByRole('button', { name: 'Close third.md', exact: true }),
          ).toBeVisible();
          await editor.keyboard.press('ControlOrMeta+f');
          const find = editor.getByPlaceholder('Find', { exact: true });
          await expect(find).toBeVisible();
          await find.press('Escape');
          await expect(find).toBeHidden();
        }
        const tabs = editor.locator('[data-editor-pane-tabs] [data-editor-tab-id]');
        await expect(tabs).toHaveCount(3);
        await editor.keyboard.press('Escape');
        await expect(tabs).toHaveCount(3);

        const target = await app.browserWindow(editor);
        await app.evaluate(({ app }) => {
          if (process.platform === 'darwin') app.focus({ steal: true });
        });
        await target.evaluate((win: Electron.BrowserWindow) => {
          win.show();
          win.focus();
        });
        await expect
          .poll(() => target.evaluate((win: Electron.BrowserWindow) => win.isFocused()))
          .toBe(true);
        await expect(editor.locator('body')).toBeVisible();
        const input = WINDOWS ? null : await editor.context().newCDPSession(editor);
        const shortcut = {
          key: 'w',
          code: 'KeyW',
          windowsVirtualKeyCode: 87,
          nativeVirtualKeyCode: process.platform === 'darwin' ? 13 : 87,
          modifiers: process.platform === 'darwin' ? 4 : 2,
          text: 'w',
          unmodifiedText: 'w',
        };
        const [delivery] = await Promise.allSettled([
          (async () => {
            if (input === null) {
              return sendNativeWindowsCtrlW(app, editor, {
                deadlineAt: shortcutDeadlineAt,
                workers: test.info().config.workers,
              });
            }
            await input.send('Input.dispatchKeyEvent', { ...shortcut, type: 'rawKeyDown' });
            await input.send('Input.dispatchKeyEvent', { ...shortcut, type: 'keyUp' });
          })(),
        ]);
        expect(
          editor.isClosed(),
          delivery.status === 'rejected'
            ? String(delivery.reason)
            : 'the project window stays open',
        ).toBe(false);
        expect(
          delivery.status,
          delivery.status === 'rejected' ? String(delivery.reason) : undefined,
        ).toBe('fulfilled');
        if (delivery.status === 'fulfilled' && typeof delivery.value === 'string') {
          await test.info().attach('native-ctrl-w-delivery', {
            body: delivery.value,
            contentType: 'application/json',
          });
        }
        await expect(tabs).toHaveCount(2);

        if (input !== null) await input.detach();
      });
    }
  });
});

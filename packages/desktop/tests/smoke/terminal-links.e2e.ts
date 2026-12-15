import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { editorWindowMinSize } from '../../src/main/window-min-size.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper';
import { openFolderInWindow } from './_helpers/brain-window';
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
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
  writeFakeClaudeShim,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  projectDir: string;
  pathPrefix: string;
  userDataDir: string;
}

function seed(prefix: string): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-termlink-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-termlink-${prefix}-proj-`)));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  writeFileSync(join(brainDir, 'notes.md'), '# Notes\n\nClickable link target.\n');

  const binDir = join(tmpHome, 'fakebin');
  writeFakeClaudeShim(binDir, 'version');
  seedTerminalShellProfiles(tmpHome, { posixPathPrefix: binDir });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });

  return { tmpHome, projectDir: brainDir, pathPrefix: binDir, userDataDir };
}

async function launchApp(s: Seed): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...process.env,
        ...terminalSmokeEnvironment(s.tmpHome, { pathPrefix: s.pathPrefix }),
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

async function resizeEditorWindow(app: ElectronApplication, page: Page): Promise<void> {
  const minimum = editorWindowMinSize(process.platform);
  const nativeWindowHandle = await app.browserWindow(page);
  await nativeWindowHandle.evaluate((nativeWindow: unknown, size) => {
    (
      nativeWindow as { setSize: (width: number, height: number, animate: boolean) => void }
    ).setSize(size.width, size.height, false);
  }, minimum);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(minimum.width);
}

async function openRunningTerminal(app: ElectronApplication, page: Page): Promise<void> {
  const nativeWindowHandle = await app.browserWindow(page);
  const pageWindowId = await nativeWindowHandle.evaluate(
    (nativeWindow: unknown) => (nativeWindow as { id: number }).id,
  );
  await nativeWindowHandle.evaluate((nativeWindow: unknown) => {
    (nativeWindow as { focus: () => void }).focus();
  });
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null), {
      timeout: 5_000,
      message: `native window ${pageWindowId} did not become focused before opening Terminal`,
    })
    .toBe(pageWindowId);
  const label = await app.evaluate(async ({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find((i) => i.label === 'View');
    const item = view?.submenu?.items.find(
      (i) => i.label === 'Show Terminal' || i.label === 'Hide Terminal',
    );
    if (!item) throw new Error('View menu is missing the required Terminal visibility item');
    if (item.label === 'Show Terminal') item.click();
    return item.label;
  });
  expect(label).toMatch(/^(Show|Hide) Terminal$/);
  await expect(page.locator('section[aria-label="Terminal"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-terminal-status]')).toHaveAttribute(
    'data-terminal-status',
    'running',
    { timeout: 25_000 },
  );
  await waitForShellReady(
    () => page.locator('section[aria-label="Terminal"] .xterm-rows').innerText(),
    (command) => typeTerminalCommand(page, command),
  );
}

async function typeTerminalCommand(page: Page, command: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"] .xterm').click();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

async function runInTerminal(page: Page, command: string, marker: string): Promise<void> {
  await typeTerminalCommand(page, command);
  await expect(page.locator('section[aria-label="Terminal"] .xterm-rows')).toContainText(marker, {
    timeout: 10_000,
  });
}

async function clickTerminalLink(page: Page, linkText: string): Promise<void> {
  const span = page
    .locator('section[aria-label="Terminal"] .xterm-rows span', { hasText: linkText })
    .last();
  let stableBox: { x: number; y: number; width: number; height: number } | undefined;
  await expect(
    async () => {
      stableBox = undefined;
      await span.scrollIntoViewIfNeeded();
      const stable = await span.evaluate(async (element) => {
        const first = element.getBoundingClientRect();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (!element.isConnected) return false;
        const second = element.getBoundingClientRect();
        return (
          first.x === second.x &&
          first.y === second.y &&
          first.width === second.width &&
          first.height === second.height
        );
      });
      if (!stable) throw new Error('the link moved or was replaced between two animation frames');
      const box = await span.boundingBox();
      if (box == null) throw new Error('the link has no layout box');
      stableBox = box;
    },
    `terminal link ${JSON.stringify(linkText)} did not settle in the rendered terminal`,
  ).toPass({
    timeout: 15_000,
  });

  if (stableBox == null) {
    throw new Error(`terminal link ${JSON.stringify(linkText)} has no settled layout box`);
  }
  const row = await span.locator('xpath=..').boundingBox();
  const screen = await page.locator('section[aria-label="Terminal"] .xterm-screen').boundingBox();
  if (row == null || screen == null) {
    throw new Error(`terminal link ${JSON.stringify(linkText)} has no row or screen layout box`);
  }
  const x = stableBox.x + stableBox.width / 2;
  const y = stableBox.y + stableBox.height / 2;
  const rowBelowY = row.y + row.height * 1.5;
  const otherRowY = rowBelowY < screen.y + screen.height ? rowBelowY : row.y - row.height / 2;
  await page.mouse.move(x, otherRowY);
  await page.mouse.move(x, y);
  await expect
    .poll(
      () =>
        page.locator('section[aria-label="Terminal"] .xterm-screen.xterm-cursor-pointer').count(),
      {
        timeout: 15_000,
        message: `terminal link ${JSON.stringify(linkText)} did not become active under the pointer`,
      },
    )
    .toBe(1);
  await page.mouse.click(x, y);
}

async function stubOpenExternal(app: ElectronApplication, refusals = 0): Promise<void> {
  await app.evaluate(({ shell }, refusalsLeft) => {
    const g = globalThis as unknown as { __openedExternal?: string[] };
    g.__openedExternal = [];
    let left = refusalsLeft;
    shell.openExternal = async (url: string) => {
      if (left > 0) {
        left -= 1;
        throw new Error('no browser');
      }
      g.__openedExternal?.push(url);
    };
  }, refusals);
}

async function readOpenedExternal(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    () => (globalThis as unknown as { __openedExternal?: string[] }).__openedExternal ?? [],
  );
}

const cleanup: string[] = [];
function track(...paths: string[]): void {
  cleanup.push(...paths);
}

function registerAppCleanup(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  app: ElectronApplication,
  s: Seed,
): void {
  captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
  for (const path of [s.tmpHome, s.projectDir]) {
    const index = cleanup.indexOf(path);
    if (index >= 0) cleanup.splice(index, 1);
  }
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Terminal clickable links — live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(() => {
    for (const p of cleanup.splice(0)) removeTempDirBestEffort(p);
  });

  test('clicking a printed URL opens it via shell.openExternal', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('url');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await stubOpenExternal(app);
    await openRunningTerminal(app, page);

    const url = 'https://ok-smoke.example/link';
    await runInTerminal(page, SHELL_COMMANDS.output(url), 'ok-smoke.example');

    await clickTerminalLink(page, 'ok-smoke.example');
    await expect
      .poll(() => readOpenedExternal(app), {
        timeout: 20_000,
        message: `shell.openExternal did not receive ${JSON.stringify(url)} after one click`,
      })
      .toContain(url);
  });

  test('a printed URL that the system could not open says so, and Try again opens it', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('refused');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await stubOpenExternal(app, 1);
    await openRunningTerminal(app, page);
    const url = 'https://ok-smoke.example/refused';
    await runInTerminal(page, SHELL_COMMANDS.output(url), 'ok-smoke.example');

    await clickTerminalLink(page, 'ok-smoke.example');

    await expect(page.getByText("Couldn't open the link.")).toBeVisible({ timeout: 20_000 });
    expect(await readOpenedExternal(app)).toEqual([]);
    await page.getByRole('button', { name: 'Try again', exact: true }).click({ timeout: 10_000 });
    await expect
      .poll(() => readOpenedExternal(app), {
        timeout: 20_000,
        message: `Try again did not hand ${JSON.stringify(url)} to shell.openExternal`,
      })
      .toEqual([url]);
  });

  test('clicking a printed project document from narrow Terminal reveals it in Editor', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('doc');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openRunningTerminal(app, page);
    await resizeEditorWindow(app, page);

    await expect(page.getByTestId('header-pane-button-terminal')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('[data-pane="editor"]')).toBeHidden();
    await runInTerminal(page, SHELL_COMMANDS.output('notes.md'), 'notes.md');
    await clickTerminalLink(page, 'notes.md');
    await expect
      .poll(() => page.evaluate(() => window.location.hash), {
        timeout: 20_000,
        message: 'the document link did not navigate to #/notes.md after one click',
      })
      .toBe('#/notes.md');
    await expect(page.getByTestId('header-pane-button-editor')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('[data-pane="editor"]')).toBeVisible();
    await expect(page.locator('[data-pane="terminal"]:visible')).toHaveCount(0);
    await expect(
      page.locator('[data-pane="editor"] .ProseMirror:not(.composer-prosemirror):visible').first(),
    ).toContainText('Clickable link target.');
  });
});

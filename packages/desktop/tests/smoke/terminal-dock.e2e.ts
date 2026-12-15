import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { CLOUD_SKILL_ROOTS, CLOUD_USER_SKILL_HOST_DIR } from '@inkeep/openknowledge-core';
import { folderLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { BUNDLE_SKILL_NAME } from '@inkeep/openknowledge-server';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { editorWindowMinSize } from '../../src/main/window-min-size.ts';
import { focusAppWindow } from './_helpers/app-menu';
import { smokeDesktopProduct, smokeDesktopProductName } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  openBrainOfFolder,
  openFolderInWindow,
  openNewMainWindow,
  showLocalBrain,
} from './_helpers/brain-window';
import {
  armDockRevealProbe,
  DOCK_REVEAL_BUDGET_MS,
  DOCK_REVEAL_WATCH_CEILING_MS,
  measureDockRevealMs,
  watchForDockReveal,
} from './_helpers/dock-reveal-latency';
import { dockUnitWidth, readTerminalHome, TERMINAL_CARD } from './_helpers/dock-workspace';
import { attachDomState, describeDomState } from './_helpers/dom-state';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopApp, readBootLog, waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentSkipped } from './_helpers/mcp-consent.ts';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { closeAppForRelaunch } from './_helpers/settings-surface';
import { type LAYOUT_SETTLE_TIMEOUT_MS, pollSettledReading } from './_helpers/settled-reading';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import {
  captureTerminalStartupDiagnostics,
  waitForShellReady,
  waitForShellsFirstOutput,
} from './_helpers/terminal-ready';
import {
  buildInputReadyProbe,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
  writeFakeClaudeShim,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();
const OK_SERVER_NAME = smokeDesktopProduct(TARGET).mcpServerName;
const CLOUD_PRODUCT = smokeDesktopProductName(TARGET) === 'cloud';
const CLAUDE_SETUP = {
  dialogName: CLOUD_PRODUCT ? 'Claude Code' : 'Claude',
  introduction:
    'Choose what OpenKnowledge sets up for Claude. Covers the Claude Code terminal and the Claude app Code tab.',
};

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const PRIMARY_MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const SHELL_COMMANDS = terminalSmokeShellCommands();
const TERMINAL_UNIT_ID = 'dock-unit-terminal';
const TERMINAL_UNIT_SELECTOR = `#${TERMINAL_UNIT_ID}`;
const AGENTS_UNIT_SELECTOR = '#dock-unit-agents';

interface SeedOpts {
  claudeJson?: Record<string, unknown> | null;
  claudeUserDir?: boolean;
  fakeClaudeOnPath?: boolean;
  fakeClaudeTui?: boolean;
  pinRestrictedPath?: boolean;
}

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
  realProjectDir: string;
  pathPrefix: string | null;
}

function seed(prefix: string, opts: SeedOpts = {}): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-term-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-term-${prefix}-proj-`)));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');

  if (opts.claudeJson !== undefined && opts.claudeJson !== null) {
    writeFileSync(join(tmpHome, '.claude.json'), JSON.stringify(opts.claudeJson, null, 2));
  }
  if (opts.claudeUserDir) {
    mkdirSync(join(tmpHome, CLOUD_USER_SKILL_HOST_DIR.claude), { recursive: true });
  }

  let pathPrefix: string | null = null;
  if (opts.fakeClaudeOnPath || opts.fakeClaudeTui) {
    const binDir = join(tmpHome, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    writeFakeClaudeShim(binDir, opts.fakeClaudeTui ? 'interactive' : 'version');
    pathPrefix = binDir;
  }
  seedTerminalShellProfiles(tmpHome, {
    posixPathPrefix: pathPrefix ?? undefined,
    posixRestrictPath: opts.pinRestrictedPath,
  });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });

  return { tmpHome, userDataDir, projectDir: brainDir, realProjectDir: brainDir, pathPrefix };
}

interface LaunchOpts {
  restrictPath?: boolean;
  connectionsAvailable?: boolean;
  phaseTrace?: boolean;
}

async function launchApp(s: Seed, opts: LaunchOpts = {}): Promise<ElectronApplication> {
  if (opts.connectionsAvailable) {
    seedMcpConsentSkipped(s.tmpHome);
  }
  return launchDesktopApp(
    electron,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...process.env,
        ...terminalSmokeEnvironment(s.tmpHome, {
          ...(s.pathPrefix ? { pathPrefix: s.pathPrefix } : {}),
          restrictPath: opts.restrictPath,
        }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_PTY_PHASE_TRACE: opts.phaseTrace ? '1' : '',
        OPENKNOWLEDGE_RECLAIM_DISABLE: opts.connectionsAvailable ? '0' : '1',
        OK_M6B_FORCE: opts.connectionsAvailable ? '1' : '0',
        ...pickedFoldersEnv(s.projectDir),
      },
    }),
    { home: s.tmpHome },
  );
}

async function showBrain(
  app: ElectronApplication,
  s: Seed,
  path: DocumentPath | null = storedDocumentPath('start.md'),
): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, s.projectDir, path ?? undefined);
  return page;
}

async function dispatchRendererMenuAction(
  action:
    | 'kill-terminal'
    | 'move-terminal'
    | 'new-terminal'
    | 'toggle-agent-panel'
    | 'toggle-terminal',
  editorPage: Page,
): Promise<void> {
  await editorPage.evaluate(async (menuAction) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'menu-action', action: menuAction });
  }, action);
}

const diagnosticNativeFocus = new WeakMap<ElectronApplication, number>();

async function focusNativeMenuWindow(app: ElectronApplication, page: Page): Promise<number> {
  const expectedEntryFocus = diagnosticNativeFocus.get(app);
  if (expectedEntryFocus !== undefined) {
    const focusedWindowId = await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null,
    );
    await test.info().attach('terminal-dock-native-focus-entry', {
      body: JSON.stringify({ expectedEntryFocus, focusedWindowId }),
      contentType: 'application/json',
    });
    expect(focusedWindowId).toBe(expectedEntryFocus);
    diagnosticNativeFocus.delete(app);
  }
  return focusAppWindow(app, page);
}

async function captureNativeTerminalClick(
  app: ElectronApplication,
  editorPage: Page,
  kind: 'placement' | 'visibility',
): Promise<string> {
  const targetWindowId = await focusNativeMenuWindow(app, editorPage);
  const receipt = await app.evaluate(
    ({ BrowserWindow, Menu }, { requested, targetWindowId }) => {
      const section = Menu.getApplicationMenu()?.items.find(
        (candidate) => candidate.label === (requested === 'placement' ? 'Terminal' : 'View'),
      );
      const labels =
        requested === 'placement'
          ? ['Move Terminal to right', 'Move Terminal to bottom']
          : ['Show Terminal', 'Hide Terminal'];
      const item = section?.submenu?.items.find((candidate) => labels.includes(candidate.label));
      if (item === undefined) throw new Error('The native terminal menu item is unavailable');
      const windows = BrowserWindow.getAllWindows();
      const deliveries: Array<{ windowId: number; webContentsId: number; action: string | null }> =
        [];
      const restorations: Array<() => void> = [];
      for (const win of windows) {
        const contents = win.webContents;
        const originalSend = contents.send;
        restorations.push(() => {
          contents.send = originalSend;
        });
        contents.send = (channel, ...args) => {
          if (channel === 'ok:menu-action') {
            const payload: unknown = args[0];
            const action =
              typeof payload === 'object' &&
              payload !== null &&
              'action' in payload &&
              typeof payload.action === 'string'
                ? payload.action
                : null;
            deliveries.push({ windowId: win.id, webContentsId: contents.id, action });
          }
          originalSend.call(contents, channel, ...args);
        };
      }
      const receipt = {
        requested,
        targetWindowId,
        label: item.label,
        enabled: item.enabled,
        focusedWindowId: BrowserWindow.getFocusedWindow()?.id ?? null,
        windows: windows.map((win) => ({
          windowId: win.id,
          webContentsId: win.webContents.id,
          visible: win.isVisible(),
          focused: win.isFocused(),
          loading: win.webContents.isLoadingMainFrame(),
        })),
        deliveries,
      };
      try {
        receipt.focusedWindowId = BrowserWindow.getFocusedWindow()?.id ?? null;
        if (receipt.focusedWindowId !== targetWindowId) {
          throw new Error('The native terminal menu target changed before the click');
        }
        item.click();
      } finally {
        for (const restore of restorations) restore();
      }
      return receipt;
    },
    { requested: kind, targetWindowId },
  );
  await test.info().attach('terminal-dock-native-click', {
    body: JSON.stringify(receipt, null, 2),
    contentType: 'application/json',
  });
  expect(receipt.focusedWindowId).toBe(targetWindowId);
  return receipt.label;
}

async function holdNativeMenuFocus(
  app: ElectronApplication,
  editorPage: Page,
): Promise<() => Promise<void>> {
  await expect(headerPaneButton(editorPage, 'Terminal')).toBeVisible();
  const editorWindow = await app.browserWindow(editorPage);
  const editorWindowId = await editorWindow.evaluate((win: Electron.BrowserWindow) => win.id);
  const otherPage = await openNewMainWindow(app, editorPage);
  const otherWindowId = await focusAppWindow(app, otherPage);
  diagnosticNativeFocus.set(app, otherWindowId);
  await test.info().attach('terminal-dock-native-focus-held', {
    body: JSON.stringify({ otherWindowId, editorWindowId }),
    contentType: 'application/json',
  });
  return async () => {
    diagnosticNativeFocus.delete(app);
    await focusAppWindow(app, editorPage);
    const focusedWindowId = await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null,
    );
    await test.info().attach('terminal-dock-native-focus-released', {
      body: JSON.stringify({ editorWindowId, focusedWindowId }),
      contentType: 'application/json',
    });
  };
}

async function clickViewTerminalItem(app: ElectronApplication, editorPage: Page): Promise<string> {
  if (process.platform === 'darwin') {
    return captureNativeTerminalClick(app, editorPage, 'visibility');
  }
  await focusNativeMenuWindow(app, editorPage);
  const label = await viewTerminalLabel(app);
  await dispatchRendererMenuAction('toggle-terminal', editorPage);
  return label;
}

async function viewTerminalLabel(app: ElectronApplication): Promise<string> {
  return app.evaluate(async ({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    if (!menu) throw new Error('application menu is unavailable');
    const view = menu?.items.find((i) => i.label === 'View');
    const item = view?.submenu?.items.find(
      (i) => i.label === 'Show Terminal' || i.label === 'Hide Terminal',
    );
    if (!item) throw new Error('View menu is missing the required Terminal visibility item');
    return item.label;
  });
}

async function waitForMenuSelectionState(page: Page, expected: boolean): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const menu = window.okDesktop?.menu;
        if (!menu) return undefined;
        const snapshot = await menu.dispatch({ kind: 'query' });
        return snapshot?.viewMenuState.hasEditorSelection;
      }),
    )
    .toBe(expected);
}

async function terminalPlacementLabel(app: ElectronApplication): Promise<string> {
  return app.evaluate(async ({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    if (!menu) throw new Error('application menu is unavailable');
    const terminal = menu.items.find((i) => i.label === 'Terminal');
    const item = terminal?.submenu?.items.find(
      (i) => i.label === 'Move Terminal to right' || i.label === 'Move Terminal to bottom',
    );
    if (!item) throw new Error('Terminal menu is missing the required placement item');
    return item.label;
  });
}

async function clickTerminalPlacementItem(
  app: ElectronApplication,
  editorPage: Page,
): Promise<void> {
  if (process.platform !== 'darwin') {
    await focusNativeMenuWindow(app, editorPage);
    await dispatchRendererMenuAction('move-terminal', editorPage);
    return;
  }
  await captureNativeTerminalClick(app, editorPage, 'placement');
}

async function clickViewAgentsItem(app: ElectronApplication, editorPage: Page): Promise<void> {
  if (process.platform !== 'darwin') {
    await dispatchRendererMenuAction('toggle-agent-panel', editorPage);
    return;
  }
  const targetWindowId = await focusNativeMenuWindow(app, editorPage);
  await app.evaluate(({ BrowserWindow, Menu }, windowId) => {
    const view = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View');
    const item = view?.submenu?.items.find(
      (candidate) => candidate.label === 'Show Agents' || candidate.label === 'Hide Agents',
    );
    if (!item) throw new Error('View menu is missing the required Agents visibility item');
    if (BrowserWindow.getFocusedWindow()?.id !== windowId) {
      throw new Error('The native Agents menu target changed before the click');
    }
    item.click();
  }, targetWindowId);
}

function restoredDockState(page: Page) {
  return page.evaluate(() => window.okDesktop?.terminal.getDockState());
}

const editorPaneButton = (page: Page) =>
  page.locator('header[data-app-header]').getByRole('button', { name: 'Editor', exact: true });

const terminalSection = (page: Page) => page.locator('section[aria-label="Terminal"]');
const terminalStatus = (page: Page) => page.locator('[data-terminal-status]');
const readinessBanner = (page: Page) =>
  page.getByRole('tabpanel').getByTestId('terminal-readiness-banner');

const activeTerminalOutput = (page: Page) =>
  page
    .getByRole('tabpanel')
    .getByRole('region', { name: 'Terminal', exact: true })
    .locator('.xterm-accessibility');

async function waitForRendererResponsive(page: Page): Promise<void> {
  await expect(async () => {
    for (let probe = 0; probe < 3; probe += 1) {
      const startedAt = Date.now();
      await page.evaluate(() => performance.now());
      expect(Date.now() - startedAt).toBeLessThan(100);
    }
  }).toPass({ timeout: 15_000, intervals: [250] });
}

async function widenEditorWindow(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const editorWindow = await app.browserWindow(page);
  await editorWindow.evaluate(
    (win: unknown, size) => {
      (win as { setSize: (w: number, h: number, animate: boolean) => void }).setSize(
        size.width,
        size.height,
        false,
      );
    },
    { width, height },
  );

  let settled = 0;
  let previous = Number.NaN;
  await expect(async () => {
    const inner = await page.evaluate(() => window.innerWidth);
    settled = inner === previous ? settled + 1 : 0;
    previous = inner;
    expect(settled).toBeGreaterThanOrEqual(3);
  }).toPass({ timeout: 10_000, intervals: [100] });

  if (previous < width - 100) {
    const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize);
    if (workArea.width < width) {
      test.skip(
        true,
        `Window settled at ${previous}px after asking for ${width}px. The primary display's work area is ${workArea.width}x${workArea.height} and cannot hold it, and this test asserts a layout the app only owes at ${width}px.`,
      );
    }
    throw new Error(
      `Window settled at ${previous}px after asking for ${width}px, on a display whose work area is ${workArea.width}x${workArea.height} and could have held it. That is a window-sizing bug, not a display limit.`,
    );
  }
}

async function revealTerminalSurface(app: ElectronApplication, target: Locator): Promise<void> {
  await expect(async () => {
    if (await target.isVisible()) return;
    await clickViewTerminalItem(app, target.page());
    await expect(target).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 15_000 });
}

async function openTerminal(app: ElectronApplication, page: Page): Promise<void> {
  await revealTerminalSurface(app, terminalSection(page));
}

async function waitForStatus(
  page: Page,
  status: string,
  timeoutMs = 20_000,
  {
    foreground = 'shell',
    onPrimaryPromptFailure,
  }: { foreground?: 'shell' | 'program'; onPrimaryPromptFailure?: () => Promise<void> } = {},
): Promise<void> {
  await expect(terminalStatus(page)).toHaveAttribute('data-terminal-status', status, {
    timeout: timeoutMs,
  });
  if (status === 'running' && foreground === 'shell') {
    await waitForShellReady(
      () => readTerminalText(page),
      (command) => typeInTerminal(page, `${command}\r`),
      { onPrimaryPromptFailure },
    );
  }
}

async function attachTerminalStartupDiagnostics(page: Page, home: string): Promise<void> {
  await captureTerminalStartupDiagnostics({
    readBootLog: () => readBootLog(home),
    readTerminalDom: async () => ({
      a11y: await page.locator('.xterm-accessibility').allTextContents(),
      rows: await page.locator('.xterm-rows').allTextContents(),
    }),
    captureScreen: ({ quality }) => page.screenshot({ type: 'jpeg', quality }),
    attach: (name, attachment) => test.info().attach(name, attachment),
  });
}

async function ensureBottomDock(page: Page): Promise<void> {
  await expect
    .poll(() => readTerminalHome(page), { timeout: 10_000 })
    .toMatchObject({ placement: 'bottom', geometry: 'bottom' });
}

async function typeInTerminal(page: Page, text: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"] .xterm').click();
  await page.keyboard.type(text);
}

async function readTerminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sec = document.querySelector('section[aria-label="Terminal"]');
    if (!sec) return '';
    const a11y = sec.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = sec.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function readTerminalRows(page: Page): Promise<string> {
  return page.evaluate(
    () => document.querySelector('section[aria-label="Terminal"] .xterm-rows')?.textContent ?? '',
  );
}

type HeaderPane = 'Agents' | 'Terminal';

const headerPaneButton = (page: Page, pane: HeaderPane) =>
  page.locator('header[data-app-header]').getByRole('button', { name: pane, exact: true });

async function expectHeaderPanes(
  page: Page,
  pressed: Readonly<Record<HeaderPane, boolean>>,
  timeout = 10_000,
): Promise<void> {
  for (const pane of ['Agents', 'Terminal'] as const) {
    await expect(headerPaneButton(page, pane)).toHaveAttribute(
      'aria-pressed',
      String(pressed[pane]),
      { timeout },
    );
  }
}

async function activeElementTestId(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const active = document.activeElement;
    return active?.getAttribute('data-testid') ?? active?.tagName ?? null;
  });
}

async function terminalHasFocus(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const sec = document.querySelector('section[aria-label="Terminal"]');
    return sec?.contains(document.activeElement) ?? false;
  });
}

async function viewMenuPaneLabels(
  app: ElectronApplication,
): Promise<{ agents: string | undefined; terminal: string | undefined }> {
  return app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View');
    const labelOf = (labels: readonly string[]) =>
      view?.submenu?.items.find((item) => labels.includes(item.label))?.label;
    return {
      agents: labelOf(['Show Agents', 'Hide Agents']),
      terminal: labelOf(['Show Terminal', 'Hide Terminal']),
    };
  });
}

async function clickTerminalMenuItem(
  app: ElectronApplication,
  page: Page,
  item:
    | { label: 'New Terminal'; action: 'new-terminal' }
    | { label: 'Kill Terminal'; action: 'kill-terminal' },
): Promise<void> {
  if (process.platform !== 'darwin') {
    await dispatchRendererMenuAction(item.action, page);
    return;
  }
  const targetWindowId = await focusNativeMenuWindow(app, page);
  await expect(async () => {
    const clicked = await app.evaluate(
      ({ BrowserWindow, Menu }, { label, windowId }) => {
        const terminal = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Terminal');
        const menuItem = terminal?.submenu?.items.find((i) => i.label === label);
        if (!menuItem?.enabled) return false;
        if (BrowserWindow.getFocusedWindow()?.id !== windowId) {
          throw new Error('The native Terminal menu target changed before the click');
        }
        menuItem.click();
        return true;
      },
      { label: item.label, windowId: targetWindowId },
    );
    expect(clicked, `Terminal > ${item.label} is not enabled yet`).toBe(true);
  }).toPass({ timeout: 10_000 });
}

const IN_WINDOW_MENU_RECOVERY = 'in-window-menu-recovery';

function describeCoveringLayer(state: string): string {
  try {
    const parsed = JSON.parse(state) as { crashInviteDialog?: boolean; dialogs?: number };
    if (parsed.crashInviteDialog === true)
      return 'the crash-invite bug report dialog was covering the page';
    if ((parsed.dialogs ?? 0) > 0) return 'a dialog was covering the page';
  } catch {}
  return 'no dialog was observed, but the header pane buttons were unreachable';
}

async function recordInWindowMenuRecovery(page: Page, moment: string): Promise<void> {
  const info = test.info();
  const ordinal =
    info.annotations.filter((annotation) => annotation.type === IN_WINDOW_MENU_RECOVERY).length + 1;
  const state = await describeDomState(page);
  const layer = describeCoveringLayer(state);
  info.annotations.push({
    type: IN_WINDOW_MENU_RECOVERY,
    description: `#${ordinal} ${moment}: ${layer}; Escape pressed. ${state}`,
  });
  await attachDomState(info, page, `${IN_WINDOW_MENU_RECOVERY}-${ordinal}`);
  console.log(
    `[smoke] ${IN_WINDOW_MENU_RECOVERY} #${ordinal} ${moment}: ${layer}; pressing Escape: ${state}`,
  );
}

async function dismissCrashInviteIfShown(page: Page, moment: string): Promise<boolean> {
  const invite = page.getByTestId('report-bug-crash-invite');
  if (!(await invite.isVisible())) return false;
  await recordInWindowMenuRecovery(page, moment);
  await page.keyboard.press('Escape');
  await expect(invite).toBeHidden({ timeout: 5_000 });
  return true;
}

async function clickInWindowViewTerminalItem(page: Page): Promise<void> {
  const trigger = page
    .getByTestId('app-menubar')
    .getByRole('menuitem', { name: 'View', exact: true });
  const item = page.getByRole('menuitem', { name: /^(Show|Hide) Terminal/ });
  try {
    await expect(async () => {
      await dismissCrashInviteIfShown(page, 'before opening the View menu');
      if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
        await trigger.focus();
        await page.keyboard.press('Enter');
      }
      await expect(item).toBeVisible({ timeout: 2_000 });
      await item.click({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  } catch (error) {
    throw new Error(
      `the in-window View menu did not open and select its Terminal item: ${await describeDomState(page)}`,
      { cause: error },
    );
  }
  await expect(page.getByRole('menu')).toHaveCount(0, { timeout: 5_000 });
  await settleHeaderAfterInWindowMenu(page);
}

async function settleHeaderAfterInWindowMenu(page: Page): Promise<void> {
  const agentsButton = headerPaneButton(page, 'Agents');
  try {
    await expect(agentsButton).toBeVisible({ timeout: 3_000 });
    return;
  } catch {}
  if (!(await dismissCrashInviteIfShown(page, 'after the View menu closed'))) {
    await recordInWindowMenuRecovery(page, 'after the View menu closed');
    await page.keyboard.press('Escape');
  }
  try {
    await expect(agentsButton).toBeVisible({ timeout: 5_000 });
  } catch (error) {
    throw new Error(
      `the header pane buttons stayed unreachable after Escape: ${await describeDomState(page)}`,
      { cause: error },
    );
  }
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

test.describe.configure({ lock: '-exclusive-' });

test.describe('Docked terminal — live Electron', () => {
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

  test('first open mounts the live panel (no consent dialog)', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('default-on');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true, phaseTrace: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000, {
      onPrimaryPromptFailure: () => attachTerminalStartupDiagnostics(page, s.tmpHome),
    });
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('View-menu Terminal item toggles the panel and flips label', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('toggle');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);

    expect(await viewTerminalLabel(app)).toBe('Show Terminal');
    await revealTerminalSurface(app, terminalSection(page));
    await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Hide Terminal');

    await clickViewTerminalItem(app, page);
    await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Show Terminal');
  });

  test('native Terminal placement action follows the current home', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('placement-menu');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);

    const releaseNativeFocus = await holdNativeMenuFocus(app, page);
    try {
      expect(await terminalPlacementLabel(app)).toBe('Move Terminal to right');
      await clickTerminalPlacementItem(app, page);
      await expect
        .poll(() => terminalPlacementLabel(app), { timeout: 8_000 })
        .toBe('Move Terminal to bottom');

      await clickTerminalPlacementItem(app, page);
      await expect
        .poll(() => terminalPlacementLabel(app), { timeout: 8_000 })
        .toBe('Move Terminal to right');
    } finally {
      await releaseNativeFocus();
    }
  });

  test('Terminal header placement is symmetric', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('header-placement');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);

    await widenEditorWindow(app, page, 1900, 900);
    await openTerminal(app, page);
    await ensureBottomDock(page);

    const moveRightButton = page.getByRole('button', { name: 'Move Terminal to right' });
    await expect(moveRightButton).toBeVisible();
    await moveRightButton.click();
    await expect
      .poll(() => readTerminalHome(page), { timeout: 10_000 })
      .toMatchObject({ placement: 'right', geometry: 'right' });
    await expect(page.locator(`${TERMINAL_CARD} section[aria-label="Terminal"]`)).toBeVisible();

    const moveBottomButton = page.getByRole('button', { name: 'Move Terminal to bottom' });
    await expect(moveBottomButton).toBeVisible();
    await moveBottomButton.click();
    await expect
      .poll(() => readTerminalHome(page), { timeout: 10_000 })
      .toMatchObject({ placement: 'bottom', geometry: 'bottom' });
    await expect(moveRightButton).toBeVisible();
  });

  test('toggle reveals the dock and mounts the terminal inside their liveness budgets', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('perf');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);

    await waitForRendererResponsive(page);

    const editorWindow = await app.browserWindow(page);
    const releaseNativeFocus = await holdNativeMenuFocus(app, page);
    try {
      const t0 = await page.evaluate(() => performance.now());
      const dockElapsed = await measureDockRevealMs({
        armProbe: () => armDockRevealProbe(page, TERMINAL_UNIT_ID, DOCK_REVEAL_WATCH_CEILING_MS),
        watchForReveal: () =>
          watchForDockReveal(
            (script) =>
              editorWindow.evaluate(
                (win: Electron.BrowserWindow, code) => win.webContents.executeJavaScript(code),
                script,
              ),
            TERMINAL_UNIT_ID,
            DOCK_REVEAL_WATCH_CEILING_MS,
          ),
        triggerReveal: async () => {
          expect(await clickViewTerminalItem(app, page)).toBe('Show Terminal');
        },
      });
      console.log(`[dock-reveal] revealMs=${dockElapsed.toFixed(1)}`);
      await expect(page.locator(TERMINAL_UNIT_SELECTOR)).toBeVisible();
      expect(dockElapsed).toBeLessThan(DOCK_REVEAL_BUDGET_MS);

      const mountBudgetMs = 15_000;
      await page.waitForSelector('section[aria-label="Terminal"]', {
        state: 'attached',
        timeout: mountBudgetMs * 2,
      });
      const mountElapsed = await page.evaluate((start) => performance.now() - start, t0);
      expect(mountElapsed).toBeLessThan(mountBudgetMs);
    } finally {
      await releaseNativeFocus();
    }
  });

  test('native View Agents helper addresses its editor after another window takes focus', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('agents-target');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await expectHeaderPanes(page, { Agents: false, Terminal: false }, 20_000);

    const releaseNativeFocus = await holdNativeMenuFocus(app, page);
    try {
      await clickViewAgentsItem(app, page);
      await expectHeaderPanes(page, { Agents: true, Terminal: false });
    } finally {
      await releaseNativeFocus();
    }
  });

  const terminalTargetCases: Parameters<typeof clickTerminalMenuItem>[2][] = [
    { label: 'New Terminal', action: 'new-terminal' },
    { label: 'Kill Terminal', action: 'kill-terminal' },
  ];
  for (const item of terminalTargetCases) {
    test(`native ${item.label} helper addresses its editor after another window takes focus`, async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const s = seed(`${item.action}-target`);
      track(s.tmpHome, s.projectDir);
      const app = await launchApp(s, { restrictPath: true });
      registerAppCleanup(captureStderrFor, app, s);
      const page = await showBrain(app, s);
      await headerPaneButton(page, 'Terminal').click();
      await waitForStatus(page, 'running', 25_000);
      const tabs = page.getByRole('tablist', { name: 'Terminal sessions' }).getByRole('tab');
      await expect(tabs).toHaveCount(1);

      const releaseNativeFocus = await holdNativeMenuFocus(app, page);
      try {
        await clickTerminalMenuItem(app, page, item);
        if (item.action === 'new-terminal') {
          await expect(tabs).toHaveCount(2, { timeout: 15_000 });
        } else {
          await expectHeaderPanes(page, { Agents: false, Terminal: false });
          await expect(terminalSection(page)).toBeHidden();
        }
      } finally {
        await releaseNativeFocus();
      }
    });
  }

  test('shell starts at project root and runs commands', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('cmd');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await typeInTerminal(page, `${SHELL_COMMANDS.cwd}\r`);
    const tail = basename(s.realProjectDir);
    await expect.poll(() => readTerminalText(page), { timeout: 15_000 }).toContain(tail);

    const afterMarker = buildInputReadyProbe();
    await typeInTerminal(page, `${afterMarker.command}\r`);
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain(afterMarker.marker);
  });

  test('a window-resize storm keeps the shell responsive and settles the PTY at the fitted grid', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('resize-storm');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    const readColumns = async (marker: string) => {
      const output = await readTerminalText(page);
      return Number(new RegExp(`${marker}=(\\d+)`).exec(output)?.[1]);
    };
    await typeInTerminal(page, `${SHELL_COMMANDS.columns('BEFORE_COLS')}\r`);
    let beforeColumns = 0;
    await expect
      .poll(
        async () => {
          beforeColumns = await readColumns('BEFORE_COLS');
          return beforeColumns;
        },
        { timeout: 15_000 },
      )
      .toBeGreaterThan(0);
    const beforeWidth = await dockUnitWidth(page, 'terminal');

    await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('no window to resize');
      const [w, h] = win.getSize();
      for (let i = 0; i < 24; i++) {
        const dw = (i % 2 === 0 ? -1 : 1) * (8 + (i % 5) * 6);
        win.setSize(w + dw, h, false);
        await new Promise((r) => setTimeout(r, 40));
      }
      win.setSize(w, h, false);
    });

    await expect.poll(() => dockUnitWidth(page, 'terminal'), { timeout: 15_000 }).toBe(beforeWidth);
    let probeNumber = 0;
    let pendingProbe: string | undefined;
    await expect
      .poll(
        async () => {
          if (pendingProbe === undefined) {
            probeNumber += 1;
            pendingProbe = `AFTER_COLS_${probeNumber}`;
            await typeInTerminal(page, `${SHELL_COMMANDS.columns(pendingProbe)}\r`);
          }
          const afterColumns = await readColumns(pendingProbe);
          if (Number.isNaN(afterColumns)) return Number.POSITIVE_INFINITY;
          pendingProbe = undefined;
          return Math.abs(afterColumns - beforeColumns);
        },
        {
          timeout: 10_000,
          message: `the PTY returns to its pre-storm width of ${beforeColumns} columns`,
        },
      )
      .toBeLessThanOrEqual(2);
  });

  test('terminal tab strip carries no collapse or legacy dock chrome while the header Terminal button reads on', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('dock-controls');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);
    await expect(page.getByTestId('header-pane-button-terminal')).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 10_000 },
    );
    await expect(page.getByRole('button', { name: 'Collapse Ask AI', exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: /^Collapse(?! Ask AI$)/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Dock terminal to the/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Drag to dock the terminal' })).toHaveCount(0);
  });

  test('the terminal lives in its own card under the editor, never in the chat pane', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('dock-edges');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await expect
      .poll(() => readTerminalHome(page), { timeout: 10_000 })
      .toEqual({ placement: 'bottom', geometry: 'bottom', painted: true });
    await expect(
      page.locator(`${TERMINAL_CARD} [data-terminal-panel-mount] section[aria-label="Terminal"]`),
    ).toBeVisible();
    await expect(
      page.locator('[data-agents-panel-mount] section[aria-label="Terminal"]'),
    ).toHaveCount(0);
  });

  test('panel exposes region + screen-reader mode + AA contrast', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('a11y');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible();
    await expect(page.locator('section[aria-label="Terminal"] .xterm-accessibility')).toHaveCount(
      1,
    );
  });

  test('Escape reaches the terminal; CmdOrCtrl+J is the no-trap exit', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('escape');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    const focusInTerminal = () =>
      page.evaluate(() => {
        const sec = document.querySelector('section[aria-label="Terminal"]');
        return sec?.contains(document.activeElement) ?? false;
      });

    await page.locator('section[aria-label="Terminal"] .xterm').click();
    await expect.poll(focusInTerminal).toBe(true);

    await page.keyboard.press('Escape');
    await expect.poll(focusInTerminal).toBe(true);

    await clickViewTerminalItem(app, page);
    await expect.poll(focusInTerminal).toBe(false);
  });

  test('Ctrl+` collapses the dock from inside a focused terminal', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('ctrl-backtick');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true, phaseTrace: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000, {
      onPrimaryPromptFailure: () => attachTerminalStartupDiagnostics(page, s.tmpHome),
    });

    const focusInTerminal = () =>
      page.evaluate(() => {
        const sec = document.querySelector('section[aria-label="Terminal"]');
        return sec?.contains(document.activeElement) ?? false;
      });

    await page.locator('section[aria-label="Terminal"] .xterm').click();
    await expect.poll(focusInTerminal).toBe(true);
    expect(await viewTerminalLabel(app)).toBe('Hide Terminal');

    await page.keyboard.press('Control+Backquote');
    await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Show Terminal');
    await expect.poll(focusInTerminal).toBe(false);

    await page.keyboard.press('Control+Backquote');
    await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Hide Terminal');
  });

  test('a hidden terminal is inert and gives up focus', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('inert');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);
    await ensureBottomDock(page);
    await page.locator('section[aria-label="Terminal"] .xterm').click();

    await clickViewTerminalItem(app, page);
    await expect(page.locator(TERMINAL_UNIT_SELECTOR)).toHaveAttribute('inert', '', {
      timeout: 10_000,
    });
    await expect(page.locator('[data-terminal-panel-mount]')).toHaveAttribute('inert', '');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const sec = document.querySelector('section[aria-label="Terminal"]');
          return sec?.contains(document.activeElement) ?? false;
        }),
      )
      .toBe(false);
  });

  test('panel height persists across reopen and reload', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('resize');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);
    await ensureBottomDock(page);

    const panel = page.locator(TERMINAL_UNIT_SELECTOR);
    const heightBefore = await panel.evaluate((el) => el.getBoundingClientRect().height);

    const handle = page.getByRole('separator', { name: 'Resize Terminal', exact: true });
    await expect(handle).toBeVisible();
    const box = await handle.boundingBox();
    if (box == null) throw new Error('bottom terminal seam has no bounding box');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y - 160, { steps: 12 });
    await page.mouse.up();

    await pollSettledReading(() => panel.evaluate((el) => el.getBoundingClientRect().height), {
      reading: 'height',
      of: '#dock-unit-terminal after resize',
      timeout: 10_000 satisfies typeof LAYOUT_SETTLE_TIMEOUT_MS,
    }).toBeGreaterThan(heightBefore);

    const heightAfter = await panel.evaluate((el) => el.getBoundingClientRect().height);

    await clickViewTerminalItem(app, page);
    await expect(panel).toHaveAttribute('inert', '', { timeout: 10_000 });
    await clickViewTerminalItem(app, page);
    await expect(terminalSection(page)).toBeVisible({ timeout: 10_000 });
    await pollSettledReading(
      async () => {
        const heightReopen = await panel.evaluate((el) => el.getBoundingClientRect().height);
        return Math.abs(heightReopen - heightAfter);
      },
      {
        reading: 'reopened height difference',
        of: '#dock-unit-terminal',
        timeout: 10_000 satisfies typeof LAYOUT_SETTLE_TIMEOUT_MS,
      },
    ).toBeLessThan(2);

    await page.reload();
    await expect(terminalSection(page)).toBeVisible({ timeout: 20_000 });
    await pollSettledReading(
      async () => {
        const heightReload = await panel.evaluate((el) => el.getBoundingClientRect().height);
        return Math.abs(heightReload - heightAfter);
      },
      {
        reading: 'reloaded height difference',
        of: '#dock-unit-terminal',
        timeout: 10_000 satisfies typeof LAYOUT_SETTLE_TIMEOUT_MS,
      },
    ).toBeLessThan(2);
  });

  test('shell exit shows restart; banner hidden on exit', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('exit');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await typeInTerminal(page, 'exit\r');
    await waitForStatus(page, 'exited', 15_000);
    await expect(page.getByRole('alert')).toBeVisible({ timeout: 5_000 });
    const restart = page.getByRole('button', { name: /Restart terminal/i });
    await expect(restart).toBeVisible();
    await expect(readinessBanner(page)).toHaveCount(0);

    await restart.click();
    await waitForStatus(page, 'running', 25_000);
    const afterRestart = buildInputReadyProbe();
    await typeInTerminal(page, `${afterRestart.command}\r`);
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain(afterRestart.marker);
  });

  test('plain terminal stays quiet; missing Claude launch shows Get-Claude-Code banner', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('claude-missing', { pinRestrictedPath: true });
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await expect(readinessBanner(page)).toHaveCount(0);

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('openknowledge:terminal-launch', {
          detail: { kind: 'cli', prompt: '', cli: 'claude', stage: false },
        }),
      );
    });

    const banner = page.getByRole('tabpanel').getByTestId('terminal-cli-missing-banner');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText('installed or on your PATH');
    await expect(page.getByRole('button', { name: 'Get Claude Code' })).toBeVisible();
  });

  test('Connect tools opens Claude setup and can restart the terminal afterward', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('mcp-rewire', {
      fakeClaudeTui: true,
      claudeJson: { mcpServers: { 'some-other': { command: 'noop' } } },
      claudeUserDir: CLOUD_PRODUCT,
    });
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true, connectionsAvailable: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await expect(readinessBanner(page)).toHaveCount(0);
    const initialSessions = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(initialSessions).toHaveLength(1);

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('openknowledge:terminal-launch', {
          detail: { kind: 'cli', prompt: '', cli: 'claude', stage: false },
        }),
      );
    });

    const banner = readinessBanner(page);
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText('OpenKnowledge tools');
    await page.getByRole('button', { name: 'Connect tools' }).click();
    const setup = page.getByRole('dialog', { name: CLAUDE_SETUP.dialogName, exact: true });
    await expect(setup).toContainText(CLAUDE_SETUP.introduction);
    await expect(page.getByText('Welcome to OpenKnowledge', { exact: true })).toHaveCount(0);
    await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(banner).toBeVisible();

    await page.getByRole('button', { name: 'Connect tools' }).click();
    if (CLOUD_PRODUCT) {
      await expect(
        setup.getByRole('checkbox', { name: 'Global MCP server', exact: true }),
      ).toBeChecked();
      await expect(setup.getByRole('checkbox', { name: 'Skill', exact: true })).toBeChecked();
    } else {
      await setup.getByRole('checkbox', { name: 'Global MCP server', exact: true }).uncheck();
      await setup
        .getByRole('checkbox', { name: 'OpenKnowledge discovery skill', exact: true })
        .uncheck();
    }
    await setup.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(setup).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    const restartNotice = page.getByTestId('terminal-restart-banner');
    await expect(restartNotice).toContainText(
      'Restart this terminal session to use the newly installed OpenKnowledge tools.',
    );
    const beforeRestart = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(beforeRestart).toHaveLength(2);
    const terminalOutput = activeTerminalOutput(page);
    await expect(terminalOutput).toContainText('FAKE_CLAUDE_TUI_READY');
    await restartNotice.getByRole('button', { name: 'Restart terminal' }).click();
    await expect(restartNotice).toHaveCount(0);
    await expect
      .poll(async () => {
        const sessions = await page.evaluate(() => window.okDesktop?.terminal.list());
        return sessions?.filter(
          (session) => !beforeRestart?.some((old) => old.ptyId === session.ptyId),
        ).length;
      })
      .toBe(1);
    const afterRestart = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(afterRestart).toHaveLength(2);
    expect(afterRestart).toEqual(expect.arrayContaining(initialSessions ?? []));
    await expect(terminalOutput).toContainText('FAKE_CLAUDE_TUI_READY');
    await expect(banner).toHaveCount(0);
    if (CLOUD_PRODUCT) {
      expect(
        JSON.parse(readFileSync(join(s.tmpHome, '.claude.json'), 'utf8')).mcpServers[
          OK_SERVER_NAME
        ],
      ).toBeDefined();
      expect(
        existsSync(
          join(
            s.tmpHome,
            ...CLOUD_SKILL_ROOTS.user.claude.split('/'),
            BUNDLE_SKILL_NAME.discovery,
            'SKILL.md',
          ),
        ),
      ).toBe(true);
    } else {
      expect(
        JSON.parse(readFileSync(join(s.projectDir, '.mcp.json'), 'utf8')).mcpServers[
          OK_SERVER_NAME
        ],
      ).toBeDefined();
      expect(existsSync(join(s.projectDir, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(
        true,
      );
    }
  });

  test('a renderer reload preserves the open terminal and its live session', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('reload-survival');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await openTerminal(app, page);
    await waitForStatus(page, 'running', 25_000);

    await typeInTerminal(
      page,
      `${SHELL_COMMANDS.setEnvironment('OK_RELOAD_MARKER', 'OKRELOAD_SURVIVED_351')}\r`,
    );
    await typeInTerminal(page, `${SHELL_COMMANDS.readEnvironment('OK_RELOAD_MARKER', 'before')}\r`);
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('before=[OKRELOAD_SURVIVED_351]');

    await page.reload();

    await expect(terminalSection(page)).toBeVisible({ timeout: 20_000 });
    await waitForStatus(page, 'running', 25_000);

    await typeInTerminal(page, `${SHELL_COMMANDS.readEnvironment('OK_RELOAD_MARKER', 'marker')}\r`);
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('marker=[OKRELOAD_SURVIVED_351]');
  });

  test('the primary-modifier J shortcuts stage a new CLI tab and toggle visibility', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('stage', { fakeClaudeTui: true });
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await waitForWindowByMode(app, 'main');
    const { brainId } = await openBrainOfFolder(page, s.projectDir);
    const { promise: holdSessionsHost, resolve: releaseSessionsHost } =
      Promise.withResolvers<void>();
    let sessionsHostHeld = false;
    await page.route(/^ok-app:\/\/localhost\/assets\/SessionsHost-[\w-]+\.js$/, async (route) => {
      sessionsHostHeld = true;
      await holdSessionsHost;
      await route.continue();
    });

    const editor = page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)');
    try {
      await Promise.all([
        showLocalBrain(page, brainId, storedDocumentPath('start.md')),
        (async () => {
          await expect(editor).toContainText('Seed document', { timeout: 30_000 });
          await page.evaluate(() => {
            localStorage.setItem('ok-ask-ai-agent-v2', 'terminal-cli:claude');
            window.dispatchEvent(new StorageEvent('storage', { key: 'ok-ask-ai-agent-v2' }));
          });
          await editor.focus();
          await page.keyboard.press(`${PRIMARY_MODIFIER}+a`);
          await expect
            .poll(() => page.evaluate(() => String(window.getSelection() ?? '')))
            .toContain('Seed document');
          await waitForMenuSelectionState(page, true);
          await expect
            .poll(() => sessionsHostHeld, { message: 'SessionsHost bundle request is held' })
            .toBe(true);
          await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+j`);
          releaseSessionsHost();
        })(),
      ]);
    } finally {
      releaseSessionsHost();
      await page.unrouteAll({ behavior: 'wait' });
    }
    await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
    await waitForStatus(page, 'running', 25_000, { foreground: 'program' });
    await expect.poll(() => readTerminalText(page), { timeout: 20_000 }).toContain('start.md');
    await expect.poll(() => readTerminalText(page), { timeout: 15_000 }).toContain('Seed document');
    const terminalTabs = terminalSection(page).getByRole('tab');
    const tabsAfterLaunch = await terminalTabs.count();

    await editor.focus();
    await page.keyboard.press(`${PRIMARY_MODIFIER}+a`);
    await page.keyboard.type('Reuse marker OKSTAGE_REUSE_742 body');
    await waitForMenuSelectionState(page, false);
    await page.keyboard.press(`${PRIMARY_MODIFIER}+a`);
    await expect
      .poll(() => page.evaluate(() => String(window.getSelection() ?? '')))
      .toContain('OKSTAGE_REUSE_742');
    await waitForMenuSelectionState(page, true);

    expect(await clickViewTerminalItem(app, page)).toBe('Hide Terminal');
    await expect(terminalSection(page)).toBeHidden();
    await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Show Terminal');

    expect(await clickViewTerminalItem(app, page)).toBe('Show Terminal');
    await expect(terminalSection(page)).toBeVisible();
    await waitForStatus(page, 'running', 25_000, { foreground: 'program' });
    await expect(terminalTabs).toHaveCount(tabsAfterLaunch);
    expect(await readTerminalText(page)).toContain('Seed document');
    expect(await readTerminalText(page)).not.toContain('OKSTAGE_REUSE_742');
  });

  test('the header Terminal button starts a focused shell and keeps it across a hide and show', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('header-shell');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    const terminalButton = headerPaneButton(page, 'Terminal');

    await expect(terminalButton).toHaveAttribute('aria-pressed', 'false', { timeout: 20_000 });
    await expect(terminalSection(page)).toBeHidden();

    await terminalButton.click();
    await expect(terminalButton).toHaveAttribute('aria-pressed', 'true');
    await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => terminalHasFocus(page), { timeout: 15_000 }).toBe(true);
    await waitForStatus(page, 'running', 25_000);

    await typeInTerminal(
      page,
      `${SHELL_COMMANDS.setEnvironment('OK_HEADER_MARKER', 'OKHEADER_KEPT_418')}\r`,
    );
    await typeInTerminal(page, `${SHELL_COMMANDS.readEnvironment('OK_HEADER_MARKER', 'before')}\r`);
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('before=[OKHEADER_KEPT_418]');

    await terminalButton.click();
    await expect(terminalButton).toHaveAttribute('aria-pressed', 'false');
    await expect(terminalSection(page)).toBeHidden();
    await expect
      .poll(() => activeElementTestId(page), { timeout: 5_000 })
      .toBe('header-pane-button-terminal');

    await page.keyboard.press('Enter');
    await expect(terminalButton).toHaveAttribute('aria-pressed', 'true');
    await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => terminalHasFocus(page), { timeout: 15_000 }).toBe(true);
    await expect(terminalStatus(page)).toHaveAttribute('data-terminal-status', 'running');
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('before=[OKHEADER_KEPT_418]');
    await typeInTerminal(page, `${SHELL_COMMANDS.readEnvironment('OK_HEADER_MARKER', 'after')}\r`);
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('after=[OKHEADER_KEPT_418]');
  });

  test('the composers stay shown while the terminal is open: a page, a folder and a new tab', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('composers');
    mkdirSync(join(s.projectDir, 'notes'));
    writeFileSync(join(s.projectDir, 'notes', 'idea.md'), '# Idea\n');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    const terminalButton = headerPaneButton(page, 'Terminal');
    const askAi = page.getByRole('textbox', { name: 'Ask AI', exact: true });

    await expect(askAi).toBeVisible({ timeout: 20_000 });
    await askAi.fill('draft kept beside the terminal');
    await terminalButton.click();
    await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
    await expect(askAi, 'the Ask AI box under a page').toBeVisible();
    await expect(askAi).toContainText('draft kept beside the terminal');

    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, folderLinkHash('notes'));
    await expect(page.getByTestId('composer-context-chip-file-notes')).toBeVisible({
      timeout: 15_000,
    });
    await expect(askAi, 'the Ask AI box in a folder view').toBeVisible();

    await page.getByRole('main').getByTestId('editor-new-tab-button').click();
    await expect(
      page.getByTestId('create-prompt-card').or(page.getByTestId('create-no-agents')),
      'the composer of a new tab',
    ).toBeVisible({ timeout: 15_000 });
    await expect(terminalSection(page)).toBeVisible();
  });

  test('a running shell completes output while Terminal is hidden at the native minimum', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('narrow-shell-continuity');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await widenEditorWindow(app, page, 1000, 700);
    await expect(terminalSection(page)).toBeHidden();
    await headerPaneButton(page, 'Terminal').click();
    await expect(terminalSection(page)).toBeVisible();
    await waitForStatus(page, 'running', 25_000);

    const initialSessions = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(initialSessions).toHaveLength(1);
    const ptyId = initialSessions?.[0]?.ptyId;
    expect(ptyId).toBeTruthy();
    await typeInTerminal(
      page,
      `${SHELL_COMMANDS.setEnvironment('OK_RESPONSIVE_SHELL', 'OK_SHELL_SURVIVED_628')}\r`,
    );
    await typeInTerminal(
      page,
      `${SHELL_COMMANDS.readEnvironment('OK_RESPONSIVE_SHELL', 'before')}\r`,
    );
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('before=[OK_SHELL_SURVIVED_628]');

    const minimum = editorWindowMinSize(process.platform);
    await widenEditorWindow(app, page, minimum.width, minimum.height);
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(768);
    await expect
      .poll(() => app.browserWindow(page).then((win) => win.evaluate((w) => w.getSize())))
      .toEqual([minimum.width, minimum.height]);
    await expect(headerPaneButton(page, 'Terminal')).toHaveAttribute('aria-pressed', 'true');
    await expect(terminalSection(page)).toBeVisible();
    await typeInTerminal(page, `${SHELL_COMMANDS.columns('NARROW_COLS')}\r`);
    await expect.poll(() => readTerminalText(page), { timeout: 15_000 }).toMatch(/NARROW_COLS=\d+/);
    const narrowColumns = Number((await readTerminalText(page)).match(/NARROW_COLS=(\d+)/)?.[1]);
    expect(narrowColumns).toBeGreaterThan(0);

    const waitingPath = join(s.projectDir, 'terminal-waiting');
    const releasePath = join(s.projectDir, 'terminal-release');
    const acknowledgementPath = join(s.projectDir, 'terminal-completed');
    await typeInTerminal(
      page,
      `${SHELL_COMMANDS.waitForFileThenOutput(releasePath, waitingPath, acknowledgementPath, 'OK_TERMINAL_WAITING_628')}\r`,
    );
    await expect.poll(() => existsSync(waitingPath), { timeout: 15_000 }).toBe(true);

    await editorPaneButton(page).click();
    await expect(terminalSection(page)).toBeHidden();
    await expect(editorPaneButton(page)).toHaveAttribute('aria-pressed', 'true');
    writeFileSync(releasePath, 'OK_TERMINAL_COMPLETED_628\n');
    await expect.poll(() => existsSync(acknowledgementPath), { timeout: 15_000 }).toBe(true);
    expect(readFileSync(acknowledgementPath, 'utf8')).toContain('OK_TERMINAL_COMPLETED_628');
    expect((await page.evaluate(() => window.okDesktop?.terminal.list()))?.[0]?.ptyId).toBe(ptyId);

    await headerPaneButton(page, 'Terminal').click();
    await expect(terminalSection(page)).toBeVisible();
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('OK_TERMINAL_COMPLETED_628');
    expect((await readTerminalRows(page)).split('OK_TERMINAL_COMPLETED_628')).toHaveLength(2);
    await typeInTerminal(
      page,
      `${SHELL_COMMANDS.readEnvironment('OK_RESPONSIVE_SHELL', 'after')}\r`,
    );
    await expect
      .poll(() => readTerminalText(page), { timeout: 15_000 })
      .toContain('after=[OK_SHELL_SURVIVED_628]');

    expect(await clickViewTerminalItem(app, page)).toBe('Hide Terminal');
    await expect(terminalSection(page)).toBeHidden();
    expect((await page.evaluate(() => window.okDesktop?.terminal.list()))?.[0]?.ptyId).toBe(ptyId);
    await headerPaneButton(page, 'Terminal').click();
    await expect(terminalSection(page)).toBeVisible();
    await widenEditorWindow(app, page, 1000, 700);
    await expect(terminalSection(page)).toBeVisible();
    await expect.poll(() => restoredDockState(page)).toMatchObject({ terminalVisible: true });
    expect((await page.evaluate(() => window.okDesktop?.terminal.list()))?.[0]?.ptyId).toBe(ptyId);
    expect((await readTerminalRows(page)).split('OK_TERMINAL_COMPLETED_628')).toHaveLength(2);
    await typeInTerminal(page, `${SHELL_COMMANDS.columns('WIDE_COLS')}\r`);
    await expect.poll(() => readTerminalText(page), { timeout: 15_000 }).toMatch(/WIDE_COLS=\d+/);
    const wideColumns = Number((await readTerminalText(page)).match(/WIDE_COLS=(\d+)/)?.[1]);
    expect(wideColumns).toBeGreaterThan(narrowColumns);
  });

  test('the header pane buttons follow the View and Terminal menus', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('header-menus');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    const terminalTabs = page.getByRole('tablist', { name: 'Terminal sessions' }).getByRole('tab');

    await expectHeaderPanes(page, { Agents: false, Terminal: false }, 20_000);
    expect(await viewTerminalLabel(app)).toBe('Show Terminal');

    expect(await clickViewTerminalItem(app, page)).toBe('Show Terminal');
    await expectHeaderPanes(page, { Agents: false, Terminal: true });
    await waitForStatus(page, 'running', 25_000);
    await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Hide Terminal');
    expect(await clickViewTerminalItem(app, page)).toBe('Hide Terminal');
    await expectHeaderPanes(page, { Agents: false, Terminal: false });

    await clickViewAgentsItem(app, page);
    await expectHeaderPanes(page, { Agents: true, Terminal: false });
    await expect(page.locator(AGENTS_UNIT_SELECTOR)).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => (await viewMenuPaneLabels(app)).agents, { timeout: 8_000 })
      .toBe('Hide Agents');
    await clickViewAgentsItem(app, page);
    await expectHeaderPanes(page, { Agents: false, Terminal: false });

    await clickTerminalMenuItem(app, page, { label: 'New Terminal', action: 'new-terminal' });
    await expectHeaderPanes(page, { Agents: false, Terminal: true });
    await expect(terminalTabs).toHaveCount(2, { timeout: 15_000 });
    await clickTerminalMenuItem(app, page, { label: 'Kill Terminal', action: 'kill-terminal' });
    await expect(terminalTabs).toHaveCount(1, { timeout: 15_000 });
    await expectHeaderPanes(page, { Agents: false, Terminal: true });
    await clickTerminalMenuItem(app, page, { label: 'Kill Terminal', action: 'kill-terminal' });
    await expectHeaderPanes(page, { Agents: false, Terminal: false });
    await expect(terminalSection(page)).toBeHidden();

    if (process.platform !== 'darwin') {
      await clickInWindowViewTerminalItem(page);
      await expectHeaderPanes(page, { Agents: false, Terminal: true });
      await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => viewTerminalLabel(app), { timeout: 8_000 }).toBe('Hide Terminal');
      await clickInWindowViewTerminalItem(page);
      await expectHeaderPanes(page, { Agents: false, Terminal: false });
    }
  });

  test('narrow View menu Hide commands keep wide dock visibility while selecting Editor', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('narrow-view-menu');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s, { restrictPath: true });
    registerAppCleanup(captureStderrFor, app, s);
    const page = await showBrain(app, s);
    await widenEditorWindow(app, page, 900, 700);
    await expectHeaderPanes(page, { Agents: false, Terminal: false });
    await expect
      .poll(() => restoredDockState(page))
      .toMatchObject({
        agentPanelVisible: false,
        terminalVisible: false,
      });

    const minimum = editorWindowMinSize(process.platform);
    await widenEditorWindow(app, page, minimum.width, minimum.height);
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(768);
    await headerPaneButton(page, 'Agents').click();
    await expectHeaderPanes(page, { Agents: true, Terminal: false });
    await expect.poll(async () => (await viewMenuPaneLabels(app)).agents).toBe('Hide Agents');
    await expect.poll(() => restoredDockState(page)).toMatchObject({ agentPanelVisible: false });

    await clickViewAgentsItem(app, page);
    await expect(editorPaneButton(page)).toHaveAttribute('aria-pressed', 'true');
    await expectHeaderPanes(page, { Agents: false, Terminal: false });
    await expect.poll(() => restoredDockState(page)).toMatchObject({ agentPanelVisible: false });

    await headerPaneButton(page, 'Terminal').click();
    await expectHeaderPanes(page, { Agents: false, Terminal: true });
    await waitForStatus(page, 'running', 25_000);
    await expect.poll(() => viewTerminalLabel(app)).toBe('Hide Terminal');
    await expect.poll(() => restoredDockState(page)).toMatchObject({ terminalVisible: false });
    await clickViewTerminalItem(app, page);
    await expect(editorPaneButton(page)).toHaveAttribute('aria-pressed', 'true');
    await expectHeaderPanes(page, { Agents: false, Terminal: false });
    await expect.poll(() => restoredDockState(page)).toMatchObject({ terminalVisible: false });
    await widenEditorWindow(app, page, 900, 700);
    await expectHeaderPanes(page, { Agents: false, Terminal: false });
    await expect
      .poll(() => restoredDockState(page))
      .toMatchObject({
        agentPanelVisible: false,
        terminalVisible: false,
      });
  });

  test('header show and hide survive a relaunch on the same profile', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(300_000);
    const s = seed('header-relaunch');
    track(s.tmpHome, s.projectDir);
    const launchOnProfile = async (): Promise<{ app: ElectronApplication; page: Page }> => {
      const app = await launchApp(s, { restrictPath: true });
      registerAppCleanup(captureStderrFor, app, s);
      return { app, page: await showBrain(app, s) };
    };
    const quitAfterMenuReads = async (
      app: ElectronApplication,
      labels: { agents: string; terminal: string },
    ): Promise<void> => {
      await expect.poll(() => viewMenuPaneLabels(app), { timeout: 8_000 }).toEqual(labels);
      await closeAppForRelaunch(app);
    };

    const first = await launchOnProfile();
    await expectHeaderPanes(first.page, { Agents: false, Terminal: false }, 20_000);
    await headerPaneButton(first.page, 'Terminal').click();
    await headerPaneButton(first.page, 'Agents').click();
    await expectHeaderPanes(first.page, { Agents: true, Terminal: true });
    await waitForShellsFirstOutput(first.page, 1);
    await quitAfterMenuReads(first.app, { agents: 'Hide Agents', terminal: 'Hide Terminal' });

    const second = await launchOnProfile();
    await expectHeaderPanes(second.page, { Agents: true, Terminal: true }, 25_000);
    await expect(terminalSection(second.page)).toBeVisible();
    await expect(second.page.locator(AGENTS_UNIT_SELECTOR)).toBeVisible();
    await waitForShellsFirstOutput(second.page, 1);
    await headerPaneButton(second.page, 'Agents').click();
    await expectHeaderPanes(second.page, { Agents: false, Terminal: true });
    await quitAfterMenuReads(second.app, { agents: 'Show Agents', terminal: 'Hide Terminal' });

    const third = await launchOnProfile();
    await expect(headerPaneButton(third.page, 'Terminal')).toHaveAttribute('aria-pressed', 'true', {
      timeout: 25_000,
    });
    await expect(headerPaneButton(third.page, 'Agents')).toHaveAttribute('aria-pressed', 'false');
    await expect(third.page.locator(AGENTS_UNIT_SELECTOR)).toBeHidden();
    await waitForShellsFirstOutput(third.page, 1);
    await headerPaneButton(third.page, 'Agents').click();
    await headerPaneButton(third.page, 'Terminal').click();
    await expectHeaderPanes(third.page, { Agents: true, Terminal: false });
    await quitAfterMenuReads(third.app, { agents: 'Hide Agents', terminal: 'Show Terminal' });

    const fourth = await launchOnProfile();
    await expect(headerPaneButton(fourth.page, 'Agents')).toHaveAttribute('aria-pressed', 'true', {
      timeout: 25_000,
    });
    await expect(headerPaneButton(fourth.page, 'Terminal')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(terminalSection(fourth.page)).toBeHidden();
  });
});

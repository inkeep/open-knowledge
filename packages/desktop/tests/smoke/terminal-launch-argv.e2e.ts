import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { editorWindowMinSize } from '../../src/main/window-min-size.ts';
import {
  nativeWindowsPrompt,
  writeNativeClaudeRecorder,
} from '../support/native-claude-recorder.test-helper.ts';
import { smokeDesktopProduct } from './_helpers/app-product.ts';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';

const OK_SERVER_NAME = smokeDesktopProduct(TARGET).mcpServerName;

const TCSH = '/bin/tcsh';
const TCSH_AVAILABLE = existsSync(TCSH);
const TCSHRC_MARKER_NAME = 'OK_SMOKE_SHELL_RC';
const TCSHRC_MARKER_VALUE = 'tcshrc';

interface Seed {
  tmpHome: string;
  projectDir: string;
  userDataDir: string;
  binDir: string;
  capturePath: string;
  stdinCapturePath: string;
  claudeBin: string;
  injectedPath: string;
  prompt: string;
}

function argvRecorderScript(capturePath: string): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "claude 0.0.0-fake"; exit 0; fi',
    `for a in "$0" "$@"; do printf '%s\\n' "$a"; done > "${capturePath}"`,
    'echo FAKE_CLAUDE_ARGV_CAPTURED',
  ].join('\n');
}

function nulArgvRecorderScript(capturePath: string): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "claude 0.0.0-fake"; exit 0; fi',
    `/usr/bin/printf '%s\\0' "\${${TCSHRC_MARKER_NAME}-}" "$0" "$@" > "${capturePath}.partial"`,
    `mv "${capturePath}.partial" "${capturePath}"`,
    'echo FAKE_CLAUDE_ARGV_CAPTURED',
  ].join('\n');
}

function seed(recorder: (capturePath: string) => string = argvRecorderScript): Seed {
  const tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-argv-home-')));
  const brainDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-argv-proj-')));
  mkdirSync(join(brainDir, '.openknowledge'), { recursive: true });
  writeFileSync(join(brainDir, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');

  seedMcpConsentComplete(tmpHome);

  const injectedPath = join(tmpHome, 'INJECTED');
  const binDir = join(tmpHome, 'fakebin');
  mkdirSync(binDir, { recursive: true });
  const capturePath = join(WINDOWS ? binDir : tmpHome, 'claude-argv.txt');
  const stdinCapturePath = join(binDir, 'claude-stdin.bin');
  const claudeBin = WINDOWS ? writeNativeClaudeRecorder(binDir) : join(binDir, 'claude');
  if (!WINDOWS) {
    writeFileSync(claudeBin, `${recorder(capturePath)}\n`);
    chmodSync(claudeBin, 0o755);
  }
  seedTerminalShellProfiles(tmpHome, {
    posixPathPrefix: binDir,
    posixRestrictPath: true,
  });

  return {
    tmpHome,
    projectDir: brainDir,
    userDataDir: userDataDirFor(tmpHome),
    binDir,
    capturePath,
    stdinCapturePath,
    claudeBin,
    injectedPath,
    prompt: WINDOWS
      ? nativeWindowsPrompt(injectedPath)
      : `Summarize what's here; do not run $(touch ${injectedPath}) or \`id\``,
  };
}

function seedTcshLaunch(): Seed {
  const s = seed(nulArgvRecorderScript);
  writeFileSync(
    join(s.tmpHome, '.tcshrc'),
    `setenv ${TCSHRC_MARKER_NAME} ${TCSHRC_MARKER_VALUE}\nsetenv PATH "${s.binDir}:$PATH"\n`,
  );
  return {
    ...s,
    prompt: [
      "Fix all: it's broken",
      '!foo starts this line and !! ends it',
      `it costs $HOME and $PATH; do not run $(touch ${s.injectedPath}) or \`touch ${s.injectedPath}\``,
      'end',
    ].join('\n'),
  };
}

async function launchApp(
  s: Seed,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...terminalSmokeEnvironment(s.tmpHome, { pathPrefix: s.binDir, restrictPath: true }),
        ...extraEnv,
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_M6B_FORCE: '1',
        ...pickedFoldersEnv(s.projectDir),
      },
    }),
  );
}

async function findEditorWindow(app: ElectronApplication): Promise<Page> {
  return waitForWindowByMode(app, 'main');
}

async function resizeEditorWindow(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const nativeWindowHandle = await app.browserWindow(page);
  await nativeWindowHandle.evaluate(
    (nativeWindow: unknown, size) => {
      (
        nativeWindow as { setSize: (width: number, height: number, animate: boolean) => void }
      ).setSize(size.width, size.height, false);
    },
    { width, height },
  );
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
}

async function clickViewTerminalItem(app: ElectronApplication, editorPage: Page): Promise<void> {
  await app.evaluate(async ({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    if (!menu) throw new Error('application menu is unavailable');
    const view = menu.items.find((i) => i.label === 'View');
    const item = view?.submenu?.items.find(
      (i) => i.label === 'Show Terminal' || i.label === 'Hide Terminal',
    );
    if (!item) throw new Error('View menu is missing the required Terminal visibility item');
    if (process.platform === 'darwin') item.click();
  });
  if (process.platform !== 'darwin') {
    await editorPage.evaluate(async () => {
      const menu = window.okDesktop?.menu;
      if (!menu) throw new Error('renderer menu bridge is unavailable');
      await menu.dispatch({ kind: 'menu-action', action: 'toggle-terminal' });
    });
  }
}

const terminalSection = (page: Page): Locator => page.locator('section[aria-label="Terminal"]');

async function readTerminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sec = document.querySelector('section[aria-label="Terminal"]');
    if (!sec) return '';
    const a11y = sec.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = sec.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function openTerminal(app: ElectronApplication, page: Page): Promise<void> {
  await expect(async () => {
    if (await terminalSection(page).isVisible()) return;
    await clickViewTerminalItem(app, page);
    await expect(terminalSection(page)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.locator('[data-terminal-status]')).toHaveAttribute(
    'data-terminal-status',
    'running',
    { timeout: 25_000 },
  );
  await waitForShellReady(
    () => readTerminalText(page),
    (command) => typeTerminalCommand(page, command),
  );
}

async function typeTerminalCommand(page: Page, command: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"] .xterm').click();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

function readRecordedArgv(capturePath: string): string[] | null {
  if (!existsSync(capturePath)) return null;
  const raw = readFileSync(capturePath, 'utf8');
  if (!raw.endsWith('\n')) return null;
  return raw.split('\n').slice(0, -1);
}

function readNativePrompt(capturePath: string): string | null {
  if (!existsSync(capturePath)) return null;
  const raw = readFileSync(capturePath, 'utf8');
  const opening = '\x1b[200~';
  const closing = '\x1b[201~\r';
  return raw.startsWith(opening) && raw.endsWith(closing)
    ? raw.slice(opening.length, -closing.length)
    : null;
}

function terminalSessionIds(page: Page): Promise<string[]> {
  return page
    .locator('[data-terminal-session]')
    .evaluateAll((sessions) =>
      sessions.flatMap((session) => session.getAttribute('data-terminal-session') ?? []),
    );
}

async function submitWindowsPrompt(
  page: Page,
  s: Seed,
  sessionsBeforeLaunch: readonly string[],
): Promise<void> {
  if (!WINDOWS) return;
  const active = page.locator(
    `[data-terminal-session]:not([inert])${sessionsBeforeLaunch
      .map((id) => `:not([data-terminal-session="${id}"])`)
      .join('')}`,
  );
  await expect(active).toHaveCount(1);
  await expect(active.locator('[data-terminal-status="running"][aria-busy="false"]')).toBeAttached({
    timeout: 25_000,
  });
  await expect(active.getByTestId('terminal-manual-submit-notice-banner')).toBeVisible();
  expect(existsSync(s.stdinCapturePath)).toBe(false);
  expect(existsSync(s.injectedPath)).toBe(false);
  await active.locator('.xterm').click();
  await page.keyboard.press('Enter');
}

function readRecordedNulArgv(capturePath: string): string[] | null {
  if (!existsSync(capturePath)) return null;
  return readFileSync(capturePath, 'utf8').split('\0').slice(0, -1);
}

test.describe('Docked terminal launch — composed argv', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a Claude launch hands the PTY the settings payload and the prompt verbatim', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed();
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await findEditorWindow(app);
    await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));
    await openTerminal(app, page);

    const written = await page.evaluate(async () => {
      const bridge = window.okDesktop;
      if (!bridge) throw new Error('okDesktop bridge is unavailable');
      return bridge.projectIntegrations.setComponent({
        component: { kind: 'editor', id: 'claude' },
        enabled: true,
      });
    });
    expect(written.ok, `project MCP write refused: ${JSON.stringify(written)}`).toBe(true);
    expect(existsSync(join(s.projectDir, '.mcp.json'))).toBe(true);

    const sessionsBeforeLaunch = await terminalSessionIds(page);
    await page.evaluate((prompt) => {
      window.dispatchEvent(
        new CustomEvent('openknowledge:terminal-launch', {
          detail: { kind: 'cli', prompt, cli: 'claude', stage: false },
        }),
      );
    }, s.prompt);

    await submitWindowsPrompt(page, s, sessionsBeforeLaunch);
    await expect
      .poll(
        () =>
          readRecordedArgv(s.capturePath) !== null &&
          (!WINDOWS || readNativePrompt(s.stdinCapturePath) !== null),
        { timeout: 45_000 },
      )
      .toBe(true);
    const recorded = readRecordedArgv(s.capturePath);
    if (recorded === null) throw new Error('recorded argv vanished after the poll');

    const [invokedAs, ...args] = recorded;
    expect(invokedAs).toBe(s.claudeBin);
    if (WINDOWS) {
      expect(args, `unexpected argv: ${JSON.stringify(args)}`).toHaveLength(2);
      expect(args[0]).toBe('--settings');
      expect(args[1]).toBe('.openknowledge/local/terminal/claude-settings-mcp.json');
      expect(JSON.parse(readFileSync(join(s.projectDir, args[1]), 'utf8'))).toEqual({
        enabledMcpjsonServers: [OK_SERVER_NAME],
      });
      expect(readNativePrompt(s.stdinCapturePath)).toBe(s.prompt);
    } else {
      expect(args, `unexpected argv: ${JSON.stringify(args)}`).toHaveLength(3);
      expect(args[0]).toBe('--settings');
      expect(args[2]).toBe(s.prompt);
      expect(JSON.parse(args[1])).toEqual({ enabledMcpjsonServers: [OK_SERVER_NAME] });
    }
    expect(existsSync(s.injectedPath)).toBe(false);
  });

  test('a Claude launch under a tcsh login shell hands the CLI a multi-line prompt as one argument', async ({
    captureStderrFor,
  }) => {
    test.skip(
      WINDOWS,
      'tcsh is a POSIX login shell; the Windows terminal starts PowerShell or cmd and never reads SHELL.',
    );
    test.skip(
      !TCSH_AVAILABLE,
      `${TCSH} is not installed on this host, so there is no tcsh login shell to launch through.`,
    );
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seedTcshLaunch();
    const app = await launchApp(s, { SHELL: TCSH });
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await findEditorWindow(app);
    await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));
    await openTerminal(app, page);

    const written = await page.evaluate(async () => {
      const bridge = window.okDesktop;
      if (!bridge) throw new Error('okDesktop bridge is unavailable');
      return bridge.projectIntegrations.setComponent({
        component: { kind: 'editor', id: 'claude' },
        enabled: true,
      });
    });
    expect(written.ok, `project MCP write refused: ${JSON.stringify(written)}`).toBe(true);

    await page.evaluate((prompt) => {
      window.dispatchEvent(
        new CustomEvent('openknowledge:terminal-launch', {
          detail: { kind: 'cli', prompt, cli: 'claude', stage: false },
        }),
      );
    }, s.prompt);

    await expect
      .poll(() => readRecordedNulArgv(s.capturePath) !== null, { timeout: 45_000 })
      .toBe(true);
    const recorded = readRecordedNulArgv(s.capturePath);
    if (recorded === null) throw new Error('recorded argv vanished after the poll');

    const [shellRc, invokedAs, ...args] = recorded;
    expect(shellRc, 'the launch did not start under a tcsh that read ~/.tcshrc').toBe(
      TCSHRC_MARKER_VALUE,
    );
    expect(invokedAs).toBe(join(s.binDir, 'claude'));
    expect(args, `unexpected argv: ${JSON.stringify(args)}`).toHaveLength(3);
    expect(args[0]).toBe('--settings');
    expect(JSON.parse(args[1])).toEqual({ enabledMcpjsonServers: [OK_SERVER_NAME] });
    expect(args[2]).toBe(s.prompt);
    expect(existsSync(s.injectedPath)).toBe(false);
  });

  test('a narrow file action selects Terminal and delivers its prompt to the real PTY', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed();
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await findEditorWindow(app);
    await resizeEditorWindow(app, page, 900, 700);
    await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));

    await expect(page.locator('[data-slot="pane-card"][data-pane="editor"]')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.okDesktop?.terminal.getDockState()))
      .toMatchObject({
        terminalVisible: false,
      });

    const minimum = editorWindowMinSize(process.platform);
    await resizeEditorWindow(app, page, minimum.width, minimum.height);
    const filesTrigger = page.locator('[data-sidebar="trigger"]');
    if ((await filesTrigger.getAttribute('aria-expanded')) !== 'true') await filesTrigger.click();
    await expect(filesTrigger).toHaveAttribute('aria-expanded', 'true');
    const file = page
      .locator('[data-slot="sidebar-container"]')
      .getByRole('treeitem', { name: 'start.md', exact: true });
    await file.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open with AI' }).click();
    const sessionsBeforeLaunch = await terminalSessionIds(page);
    await page.getByTestId('file-tree-open-in-terminal-claude').click();

    await expect(terminalSection(page)).toBeVisible();
    await expect(page.locator('[data-pane="editor"]')).toBeHidden();
    await expect(
      page.locator('header[data-app-header]').getByRole('button', { name: 'Terminal' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await submitWindowsPrompt(page, s, sessionsBeforeLaunch);
    await expect
      .poll(
        () =>
          readRecordedArgv(s.capturePath) !== null &&
          (!WINDOWS || readNativePrompt(s.stdinCapturePath) !== null),
        { timeout: 45_000 },
      )
      .toBe(true);
    const recorded = readRecordedArgv(s.capturePath);
    if (recorded === null) throw new Error('recorded argv vanished after the poll');
    expect(recorded[0]).toBe(s.claudeBin);
    if (WINDOWS) expect(readNativePrompt(s.stdinCapturePath)).toContain('start.md');
    else expect(recorded.at(-1)).toContain('start.md');
    expect(existsSync(s.injectedPath)).toBe(false);
    await expect
      .poll(() => page.evaluate(() => window.okDesktop?.terminal.getDockState()))
      .toMatchObject({
        terminalVisible: false,
      });
    await resizeEditorWindow(app, page, 900, 700);
    await expect(terminalSection(page)).toBeHidden();
  });
});

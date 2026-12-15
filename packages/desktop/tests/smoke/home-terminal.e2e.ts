import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { builtVariant } from './_helpers/desktop-target.ts';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  buildInputReadyProbe,
  buildProcessIdProbe,
  readTerminalProcessId,
  reportedWorkingDirectory,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';
const COMMAND = builtVariant().cliCommandName;
const SHELL_COMMANDS = terminalSmokeShellCommands();
const ASK_BOX_PROMPT = 'Sort my downloads by project';

interface HomeSeed {
  readonly root: string;
  readonly home: string;
  readonly bin: string;
  readonly calls: string;
}

interface ClaudeCall {
  readonly folder: string;
  readonly pin: string;
  readonly firstOnPath: string;
  readonly launchText: string;
}

const unregisteredSeeds = new Set<HomeSeed>();

function writeRecordingClaude(bin: string, calls: string): void {
  writeFileSync(
    join(bin, 'claude'),
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "claude 0.0.0-fake"; exit 0; fi',
      'launch_text=',
      'for arg in "$@"; do launch_text=$arg; done',
      `calls='${calls}'`,
      '/bin/mkdir -p "$calls"',
      'n=0',
      'while [ -e "$calls/$n" ]; do n=$((n + 1)); done',
      `/usr/bin/printf '%s\\0' "$(pwd)" "\${OK_BRAIN_ID-}" "\${PATH%%:*}" "$launch_text" > "$calls/$n.partial"`,
      '/bin/mv "$calls/$n.partial" "$calls/$n"',
      `printf 'HOME_CLI_RECORDED=[%s]\\n' "$n"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

function seed(): HomeSeed {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-home-terminal-')));
  const home = join(root, 'home');
  const bin = join(root, 'agent-cli-bin');
  mkdirSync(home);
  mkdirSync(bin);
  const calls = join(root, 'claude-calls');
  writeRecordingClaude(bin, calls);
  seedTerminalShellProfiles(home, { posixPathPrefix: bin, posixRestrictPath: true });
  return { root, home, bin, calls };
}

function commandFolder(home: string): string {
  return join(smokeUserHomeDir(home, TARGET), 'agents', 'bin');
}

function literalPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function homeSessionFolder(home: string): RegExp {
  const homeState = join(
    smokeUserHomeDir(home, TARGET),
    'agent-sessions',
    'workspaces',
    'this_device',
    'home',
  );
  const segments = [literalPattern(homeState), 'terminal-sessions', '[0-9a-f-]{36}', 'scratch'];
  return new RegExp(`^${segments.join(literalPattern(sep))}$`);
}

function readClaudeCalls(calls: string): ClaudeCall[] {
  if (!existsSync(calls)) return [];
  return readdirSync(calls)
    .filter((name) => /^\d+$/.test(name))
    .sort((a, b) => Number(a) - Number(b))
    .map((name) => {
      const [folder = '', pin = '', firstOnPath = '', launchText = ''] = readFileSync(
        join(calls, name),
        'utf8',
      )
        .split('\0')
        .slice(0, -1);
      return { folder, pin, firstOnPath, launchText };
    });
}

async function claudeCallOnceMade(calls: string, index: number): Promise<ClaudeCall> {
  await expect
    .poll(() => readClaudeCalls(calls).length, {
      timeout: 30_000,
      message: 'the stand-in Claude CLI never recorded its start',
    })
    .toBeGreaterThan(index);
  const call = readClaudeCalls(calls)[index];
  if (call === undefined) throw new Error(`Claude call ${index} vanished after it was recorded`);
  return call;
}

function expectHomeNote(launchText: string): void {
  expect(launchText.startsWith('No OpenKnowledge brain is open.'), launchText).toBe(true);
  expect(launchText).toContain('Your working folder is a temporary scratch folder');
  expect(launchText).toContain(`\`${COMMAND} brains\``);
  expect(launchText).toContain(`\`${COMMAND} brains create_local\``);
}

async function openHome(
  seeded: HomeSeed,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchDesktopInHome(
    seeded.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
      env: {
        ...terminalSmokeEnvironment(seeded.home, {
          pathPrefix: seeded.bin,
          restrictPath: true,
          pinPosixZsh: true,
        }),
        OK_DESKTOP_E2E_SMOKE: '1',
      },
      timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
    }),
  );
  captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
  unregisteredSeeds.delete(seeded);
  const page = await waitForWindowByMode(app, 'main');
  await expect
    .poll(() => new URL(page.url()).pathname, { timeout: 30_000 })
    .toMatch(/^\/this-device\/?$/);
  await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 60_000 });
  return { app, page };
}

async function terminalCapable(page: Page): Promise<boolean | undefined> {
  const snapshot = await page.evaluate(() => window.okDesktop?.menu?.dispatch({ kind: 'query' }));
  return snapshot?.terminalCapable;
}

async function sendMenuAction(
  page: Page,
  action: 'kill-terminal' | 'toggle-terminal',
): Promise<void> {
  await page.evaluate(async (menuAction) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'menu-action', action: menuAction });
  }, action);
}

async function openSettingsFromMenu(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'command', command: 'open-settings' });
  });
}

function shownTerminal(page: Page): Locator {
  return page.locator('section[aria-label="Terminal"]:visible');
}

async function readTerminal(page: Page): Promise<string> {
  const observed = await page.evaluate(() => {
    const terminal = Array.from(document.querySelectorAll('section[aria-label="Terminal"]')).find(
      (section) => section.checkVisibility(),
    );
    return {
      status: terminal
        ?.querySelector('[data-terminal-status]')
        ?.getAttribute('data-terminal-status'),
      message: terminal?.querySelector('[role="alert"]')?.textContent ?? '',
      text: `${terminal?.querySelector('.xterm-accessibility')?.textContent ?? ''}\n${terminal?.querySelector('.xterm-rows')?.textContent ?? ''}`,
    };
  });
  expect(observed.status, `the shell ended: ${observed.message}`).not.toBe('exited');
  return observed.text;
}

async function writeTerminal(page: Page, command: string): Promise<void> {
  await shownTerminal(page).locator('.xterm').click();
  await expect(shownTerminal(page).locator('.xterm-helper-textarea')).toBeFocused();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

async function expectShownTerminalRunning(page: Page): Promise<void> {
  await expect(shownTerminal(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(shownTerminal(page).locator('[data-terminal-status]')).toHaveAttribute(
    'data-terminal-status',
    'running',
    { timeout: 25_000 },
  );
}

async function shellReport(page: Page): Promise<Record<string, string | null>> {
  const markers = ['HOME_SHELL_CWD', 'HOME_SHELL_PIN', 'HOME_SHELL_FIRST_ON_PATH'] as const;
  await writeTerminal(
    page,
    [
      SHELL_COMMANDS.workingDirectory('HOME_SHELL_CWD'),
      `printf '%s=[%s]\\n' HOME_SHELL_PIN "\${OK_BRAIN_ID-}"`,
      `printf '%s=[%s]\\n' HOME_SHELL_FIRST_ON_PATH "\${PATH%%:*}"`,
    ].join('; '),
  );
  let text = '';
  await expect
    .poll(
      async () => {
        text = await readTerminal(page);
        return markers.every((marker) => reportedWorkingDirectory(marker, text) !== null);
      },
      { timeout: 15_000, message: 'the Home shell never reported where it started' },
    )
    .toBe(true);
  return Object.fromEntries(
    markers.map((marker) => [marker, reportedWorkingDirectory(marker, text)]),
  );
}

async function printShellMarker(page: Page): Promise<string> {
  const probe = buildInputReadyProbe();
  await writeTerminal(page, probe.command);
  await expect
    .poll(async () => (await readTerminal(page)).includes(probe.marker), {
      timeout: 15_000,
      message: 'the Home shell never printed the marker',
    })
    .toBe(true);
  return probe.marker;
}

async function shellProcessId(page: Page): Promise<number> {
  const probe = buildProcessIdProbe('HOME_SHELL_PID');
  await writeTerminal(page, probe.command);
  let processId = 0;
  await expect
    .poll(
      async () => {
        processId = readTerminalProcessId(probe.marker, await readTerminal(page));
        return processId;
      },
      { timeout: 15_000, message: 'the Home shell never reported its process id' },
    )
    .toBeGreaterThan(0);
  return processId;
}

function terminalSessionIds(page: Page): Promise<string[]> {
  return page
    .locator('[data-terminal-session]')
    .evaluateAll((sessions) =>
      sessions.flatMap((session) => session.getAttribute('data-terminal-session') ?? []),
    );
}

test.describe("Terminal on This Mac's Home with no brain chosen", () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test("Show Terminal opens a shell in the home directory with no brain pin and the command folder first on PATH, and Claude from the dock's new-tab menu runs in a fresh Home session folder, is told the Home note, and its folder is removed when its tab closes", async ({
    captureStderrFor,
  }) => {
    test.skip(WINDOWS, 'The stand-in agent CLI and the command folder on PATH are POSIX-only.');
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const { page } = await openHome(seeded, captureStderrFor);
    await expect
      .poll(() => terminalCapable(page), {
        timeout: 15_000,
        message: 'the Home window never reported a terminal',
      })
      .toBe(true);

    await sendMenuAction(page, 'toggle-terminal');
    await expectShownTerminalRunning(page);
    await waitForShellReady(
      () => readTerminal(page),
      (command) => writeTerminal(page, command),
    );
    expect(await shellReport(page)).toEqual({
      HOME_SHELL_CWD: seeded.home,
      HOME_SHELL_PIN: '',
      HOME_SHELL_FIRST_ON_PATH: commandFolder(seeded.home),
    });
    expect(readlinkSync(join(commandFolder(seeded.home), COMMAND))).toMatch(
      /\/cli\/bin\/[^/]+\.sh$/,
    );

    const plainShell = await terminalSessionIds(page);
    expect(plainShell).toHaveLength(1);
    await page.getByRole('button', { name: 'Choose what a new tab starts' }).click();
    await page.getByTestId('terminal-new-chat-cli-claude').click();
    const claude = await claudeCallOnceMade(seeded.calls, 0);
    expect(claude.folder).toMatch(homeSessionFolder(seeded.home));
    expect({ pin: claude.pin, firstOnPath: claude.firstOnPath }).toEqual({
      pin: '',
      firstOnPath: commandFolder(seeded.home),
    });
    expectHomeNote(claude.launchText);
    await expect.poll(() => terminalSessionIds(page)).toHaveLength(2);
    expect(existsSync(claude.folder)).toBe(true);

    await sendMenuAction(page, 'kill-terminal');
    await expect.poll(() => terminalSessionIds(page), { timeout: 15_000 }).toEqual(plainShell);
    await expect
      .poll(() => existsSync(dirname(claude.folder)), {
        timeout: 15_000,
        message: 'the closed Claude tab left its Home session folder behind',
      })
      .toBe(false);
  });

  test('a shell started on Home keeps running while the window shows Settings, and going Back to Home shows that same shell with its earlier output', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const { page } = await openHome(seeded, captureStderrFor);
    await expect
      .poll(() => terminalCapable(page), {
        timeout: 15_000,
        message: 'the Home window never reported a terminal',
      })
      .toBe(true);

    await sendMenuAction(page, 'toggle-terminal');
    await expectShownTerminalRunning(page);
    await waitForShellReady(
      () => readTerminal(page),
      (command) => writeTerminal(page, command),
    );
    const marker = await printShellMarker(page);
    const processId = await shellProcessId(page);
    const sessions = await terminalSessionIds(page);
    expect(sessions).toHaveLength(1);

    await openSettingsFromMenu(page);
    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 15_000 })
      .toMatch(/^\/~\/account\//);
    await expect(page.locator('section[aria-label="Terminal"]')).toHaveCount(0, {
      timeout: 15_000,
    });

    await page.goBack({ waitUntil: 'commit', timeout: 15_000 });
    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 15_000 })
      .toMatch(/^\/this-device\/?$/);
    await expectShownTerminalRunning(page);
    await expect.poll(() => terminalSessionIds(page), { timeout: 15_000 }).toEqual(sessions);
    await expect
      .poll(async () => (await readTerminal(page)).includes(marker), {
        timeout: 15_000,
        message: 'the Home terminal came back without the output printed before Settings',
      })
      .toBe(true);
    expect(await shellProcessId(page)).toBe(processId);
  });

  test("a prompt sent from Home's Ask box to Claude with no brain chosen starts Claude in a Home terminal with the Home note and the prompt, and the Ask box is empty afterwards", async ({
    captureStderrFor,
  }) => {
    test.skip(WINDOWS, 'The stand-in agent CLI and the command folder on PATH are POSIX-only.');
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const { page } = await openHome(seeded, captureStderrFor);
    const composer = page.getByTestId('home-composer');

    await composer.getByRole('button', { name: 'Choose agent' }).click();
    await page
      .getByRole('menu', { name: 'Choose agent' })
      .getByRole('menuitem', { name: 'Claude CLI', exact: true })
      .click();
    const ask = composer.getByRole('textbox', { name: 'Ask an agent' });
    await ask.fill(ASK_BOX_PROMPT);
    await composer.getByRole('button', { name: 'Ask Claude CLI' }).click();

    const claude = await claudeCallOnceMade(seeded.calls, 0);
    expect(claude.folder).toMatch(homeSessionFolder(seeded.home));
    expect(claude.pin).toBe('');
    expectHomeNote(claude.launchText);
    expect(claude.launchText.endsWith(ASK_BOX_PROMPT), claude.launchText).toBe(true);
    await expectShownTerminalRunning(page);
    await expect(ask).toHaveText('');
  });
});

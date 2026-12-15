import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_STOP_WAIT_MS } from '@inkeep/openknowledge-core/server';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron, expect } from '@playwright/test';
import {
  configureEphemeralGitRepositories,
  readTestServerRepository,
} from '../support/git-fixture.test-helper';
import { smokeDesktopProduct, smokeDesktopProductName } from './_helpers/app-product.ts';
import {
  endProcessByPid,
  quitHostIfStartedBy,
  type RecordedProcess,
  recordProcess,
} from './_helpers/background-host-cleanup';
import {
  CREDENTIAL_SEED_ENV,
  cloudOriginForLaunch,
  credentialSeedForLaunch,
} from './_helpers/desktop-target.ts';
import { captureAppProcess, closeAppBounded } from './_helpers/electron-cleanup.ts';
import {
  desktopLaunchOptions,
  resolveDesktopTarget,
  UNREACHABLE_UPDATE_FEED,
} from './_helpers/launch-desktop';
import { bootLogDirFor } from './_helpers/launch-readiness.ts';
import { startPackagedBackgroundHost } from './_helpers/packaged-background-host.test-helper.ts';
import { homeEnv, userDataDirFor } from './_helpers/platform-gate';
import { test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import { terminalSmokeShellCommands } from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget({ requirePackaged: true });
const PRODUCT = smokeDesktopProduct(TARGET);
const CLOUD_PRODUCT = smokeDesktopProductName(TARGET) === 'cloud';
const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const DARWIN = process.platform === 'darwin';

const APP_NAME = TARGET.appPath ? basename(TARGET.appPath, '.app') : 'OpenKnowledge';
const LOG_DIR = bootLogDirFor(process.env.HOME ?? '', TARGET);

const UNREACHABLE_FEED_SET = /^setFeedURL \(dev override\)/;
const UPDATE_ACTIVITY = ['update-available', 'update-downloaded'];
const QUIT_EXIT_WAIT_MS = 15_000;

const MAIN_PROCESS_PATTERN = `^${TARGET.targetPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( -psn_[0-9_]+)?$`;

const MAIN_PROCESS = new RegExp(MAIN_PROCESS_PATTERN);

function buildProcesses(): Pick<RecordedProcess, 'pid' | 'command'>[] {
  const appRoot = `${TARGET.appPath}/`;
  return execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' })
    .split('\n')
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      return match?.[2]?.startsWith(appRoot) ? [{ pid: Number(match[1]), command: match[2] }] : [];
    });
}

async function endWhatThisCaseStarted(preexisting: ReadonlySet<number>): Promise<void> {
  const deadline = Date.now() + HOST_STOP_WAIT_MS;
  const startedHere = () => buildProcesses().filter(({ pid }) => !preexisting.has(pid));
  for (const listed of startedHere().filter(({ command }) => MAIN_PROCESS.test(command))) {
    const app = recordProcess(listed.pid);
    if (app === null || !MAIN_PROCESS.test(app.command)) continue;
    await endProcessByPid(
      app,
      `[smoke-test] ${APP_NAME} pid ${app.pid}, which this case started, is still running after its quit, so the case ends it by pid (${app.command})`,
    );
  }
  await quitHostIfStartedBy(homedir(), new Set(startedHere().map(({ pid }) => pid)));
  while (startedHere().length > 0 && Date.now() < deadline) {
    await delay(Math.min(100, deadline - Date.now()));
  }
  expect(
    startedHere(),
    'processes of the build under test this case started and left running',
  ).toEqual([]);
}

function appIsRunning(): boolean {
  try {
    execFileSync('pgrep', ['-f', MAIN_PROCESS_PATTERN], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

interface NativeSheet {
  texts: string[];
  buttons: string[];
}

function runOnAppSheets(body: string): string {
  return execFileSync(
    'osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      `const app = Application('System Events').applicationProcesses.whose({ bundleIdentifier: ${JSON.stringify(PRODUCT.appId)} })[0]; const sheets = app.windows().flatMap((w) => w.sheets()); ${body}`,
    ],
    { encoding: 'utf8', stdio: 'pipe', timeout: 15_000 },
  ).trim();
}

function readAppWindowCount(): number {
  return Number(
    execFileSync(
      'osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        `Application('System Events').applicationProcesses.whose({ bundleIdentifier: ${JSON.stringify(PRODUCT.appId)} })[0].windows.length`,
      ],
      { encoding: 'utf8', stdio: 'pipe', timeout: 15_000 },
    ).trim(),
  );
}

function readNativeSheets(): NativeSheet[] {
  return JSON.parse(
    runOnAppSheets(
      'JSON.stringify(sheets.map((s) => ({ texts: s.staticTexts.value(), buttons: s.buttons.name() })))',
    ),
  ) as NativeSheet[];
}

function pressSheetButton(name: string): void {
  runOnAppSheets(`sheets[0].buttons.byName(${JSON.stringify(name)}).click()`);
}

function waitForExit(): void {
  const deadline = Date.now() + QUIT_EXIT_WAIT_MS;
  while (appIsRunning() && Date.now() < deadline) {
    execFileSync('sleep', ['0.25']);
  }
}

function recentLogLines(sinceMs: number): string[] {
  return readLogLinesSince(sinceMs)
    .slice(-60)
    .map((entry) =>
      [entry.time, entry.subsystem ?? entry.name, entry.event, entry.msg]
        .filter((part) => typeof part === 'string' && part.length > 0)
        .join(' '),
    );
}

function processesUnderApp(): string[] {
  try {
    return execFileSync('ps', ['-axo', 'pid,ppid,etime,stat,command'], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => TARGET.appPath !== undefined && line.includes(TARGET.appPath));
  } catch (error) {
    return [`ps failed: ${error instanceof Error ? error.message : String(error)}`];
  }
}

function describeQuitFailure(quitRequestedAt: number, quitRequestError: unknown): string {
  const requestError =
    quitRequestError instanceof Error ? quitRequestError.message : String(quitRequestError);
  const requestOutcome =
    quitRequestError === undefined
      ? 'osascript delivered the quit request'
      : requestError.includes('(-128)')
        ? `the app refused the quit; a native sheet may be up\nosascript failed: ${requestError}`
        : `osascript failed: ${requestError}`;
  const logLines = recentLogLines(quitRequestedAt - 2_000);
  return [
    requestOutcome,
    `desktop log since the quit request (${logLines.length} lines):`,
    ...logLines,
    `processes under ${TARGET.appPath}:`,
    ...processesUnderApp(),
  ].join('\n');
}

function quitAppCleanly(): void {
  const quitRequestedAt = Date.now();
  let quitRequestError: unknown;
  try {
    execFileSync(
      'osascript',
      ['-e', `tell application ${JSON.stringify(TARGET.appPath)} to quit`],
      {
        stdio: 'pipe',
      },
    );
  } catch (error) {
    quitRequestError = error;
  }
  waitForExit();
  if (appIsRunning()) {
    throw new Error(
      `${APP_NAME} did not quit after the Apple-Event quit request, and this test does not stop apps by name\n${describeQuitFailure(quitRequestedAt, quitRequestError)}`,
    );
  }
}

async function quitAppCleanlyAfter(bodyFailed: boolean): Promise<void> {
  if (!bodyFailed) {
    quitAppCleanly();
    return;
  }
  try {
    quitAppCleanly();
  } catch (quitError) {
    await attachCleanupFailure('cleanup quit failure', quitError);
  }
}

async function attachCleanupFailure(name: string, error: unknown): Promise<void> {
  const reason = error instanceof Error ? error.message : String(error);
  try {
    await test.info().attach(name, { body: reason, contentType: 'text/plain' });
  } catch (attachError) {
    const attachReason = attachError instanceof Error ? attachError.message : String(attachError);
    console.warn(`[smoke-test] ${name}: ${reason} (attach failed: ${attachReason})`);
  }
}

function makeLooseFile(): { dir: string; file: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cold-launch-loose-')));
  const file = join(dir, 'standalone.md');
  writeFileSync(file, '# Standalone\n\nOutside every project.\n');
  return { dir, file };
}

async function readVisibleTerminalText(page: Page): Promise<string> {
  return page
    .locator('section[aria-label="Terminal"]:visible')
    .first()
    .evaluate((terminal) => {
      const accessible = terminal.querySelector('.xterm-accessibility')?.textContent ?? '';
      const rows = terminal.querySelector('.xterm-rows')?.textContent ?? '';
      return `${accessible}\n${rows}`;
    });
}

async function typeInVisibleTerminal(page: Page, command: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"]:visible .xterm').click();
  await page.keyboard.type(`${command}\r`);
}

function readLogLinesSince(sinceMs: number, logDir = LOG_DIR): Array<Record<string, unknown>> {
  if (!existsSync(logDir)) return [];
  return readdirSync(logDir)
    .filter((f) => f.startsWith('desktop.'))
    .flatMap((f) =>
      readFileSync(join(logDir, f), 'utf8')
        .split('\n')
        .flatMap((line) => {
          if (line.trim().length === 0) return [];
          try {
            const entry = JSON.parse(line) as Record<string, unknown>;
            const t = typeof entry.time === 'string' ? Date.parse(entry.time) : Number.NaN;
            return Number.isFinite(t) && t >= sinceMs ? [entry] : [];
          } catch {
            return [];
          }
        }),
    );
}

function readEphemeralServerLog(sinceMs: number, file: string): { lockDir: string; port: number } {
  const matches = readLogLinesSince(sinceMs).filter(
    (entry) => entry.event === 'desktop-ephemeral-server-spawned' && entry.file === file,
  );
  const entry = matches[0];
  if (
    matches.length !== 1 ||
    !entry ||
    typeof entry.lockDir !== 'string' ||
    typeof entry.port !== 'number'
  ) {
    throw new Error(`Expected one ephemeral server log for ${file}`);
  }
  return { lockDir: entry.lockDir, port: entry.port };
}

function messageOf(entry: Record<string, unknown>): string {
  return typeof entry.msg === 'string' ? entry.msg : '';
}

async function expectUpdaterOnUnreachableFeed(sinceMs: number, logDir = LOG_DIR): Promise<void> {
  const updaterLines = () =>
    readLogLinesSince(sinceMs, logDir).filter((entry) => entry.subsystem === 'updater');
  const feedsSet = () =>
    updaterLines().filter((entry) => messageOf(entry).startsWith('setFeedURL'));
  await expect(() => {
    expect(
      feedsSet(),
      `the updater set no feed since ${new Date(sinceMs).toISOString()}`,
    ).not.toHaveLength(0);
  }).toPass({ timeout: 30_000, intervals: [500] });
  for (const feed of feedsSet()) {
    test.info().annotations.push({
      type: 'updater feed',
      description: `${String(feed.time)} ${messageOf(feed)} ${String(feed.feedUrl ?? '')}`,
    });
    expect(messageOf(feed)).toMatch(UNREACHABLE_FEED_SET);
    expect(feed.feedUrl).toBe(UNREACHABLE_UPDATE_FEED);
  }
  expect(
    updaterLines()
      .map(messageOf)
      .filter((msg) => UPDATE_ACTIVITY.some((activity) => msg.startsWith(activity))),
  ).toEqual([]);
}

interface LaunchServicesLaunch {
  readonly since: number;
  readonly handedVariables: readonly string[];
  readonly openOutput: string;
  readonly appStdoutPath: string;
  readonly appStderrPath: string;
}

function launchServicesEnv(): Record<string, string> {
  const credentialSeed = credentialSeedForLaunch(process.env);
  return {
    OPENKNOWLEDGE_UPDATER_FEED_URL: UNREACHABLE_UPDATE_FEED,
    OK_CLOUD_ORIGIN: cloudOriginForLaunch(process.env),
    OK_DESKTOP_E2E_SMOKE: '1',
    ...(credentialSeed === undefined ? {} : { [CREDENTIAL_SEED_ENV]: credentialSeed }),
  };
}

function launchViaLaunchServices(target?: string): LaunchServicesLaunch {
  const since = Date.now();
  const env = launchServicesEnv();
  const appStdoutPath = test.info().outputPath(`launch-services-${since}.stdout.log`);
  const appStderrPath = test.info().outputPath(`launch-services-${since}.stderr.log`);
  writeFileSync(appStdoutPath, '');
  writeFileSync(appStderrPath, '');
  const opened = spawnSync(
    'open',
    [
      ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      '--stdout',
      appStdoutPath,
      '--stderr',
      appStderrPath,
      '-a',
      TARGET.appPath as string,
      ...(target === undefined ? [] : [target]),
    ],
    { encoding: 'utf8' },
  );
  const openOutput = [opened.error?.message, opened.stdout, opened.stderr]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
    .trim();
  if (opened.status !== 0) {
    throw new Error(
      `open exited ${String(opened.status)} launching ${TARGET.appPath}: ${openOutput || '(no output)'}`,
    );
  }
  return {
    since,
    handedVariables: Object.keys(env),
    openOutput,
    appStdoutPath,
    appStderrPath,
  };
}

function lastLinesOf(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').trimEnd().split('\n').slice(-40);
  } catch (error) {
    return [`unreadable: ${error instanceof Error ? error.message : String(error)}`];
  }
}

function describeLaunchFailure(launch: LaunchServicesLaunch): string {
  const logLines = recentLogLines(launch.since);
  return [
    `open handed the app ${launch.handedVariables.join(', ')} and printed: ${launch.openOutput || '(nothing)'}`,
    "the app's stdout:",
    ...lastLinesOf(launch.appStdoutPath),
    "the app's stderr:",
    ...lastLinesOf(launch.appStderrPath),
    `desktop log since the launch (${logLines.length} lines):`,
    ...logLines,
    `processes under ${TARGET.appPath}:`,
    ...processesUnderApp(),
  ].join('\n');
}

async function describingLaunchOnFailure(
  launch: LaunchServicesLaunch,
  settle: () => Promise<void>,
): Promise<void> {
  try {
    await settle();
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${describeLaunchFailure(launch)}`,
      { cause: error },
    );
  }
}

function userDataOfLaunch(sinceMs: number): string {
  const relocated = readLogLinesSince(sinceMs).filter(
    (entry) => entry.event === 'desktop.updater-feed-override',
  );
  const userData = relocated.at(-1)?.userData;
  if (relocated.length !== 1 || typeof userData !== 'string') {
    throw new Error(
      `Expected one updater-feed-override userData log since ${new Date(sinceMs).toISOString()}, found ${relocated.length}`,
    );
  }
  return userData;
}

interface SavedWindowRecord {
  readonly kind: string;
  readonly path?: string;
}

function readSavedWindows(userData: string): readonly SavedWindowRecord[] {
  const state = JSON.parse(readFileSync(join(userData, 'state.json'), 'utf8')) as {
    readonly savedWindows?: readonly SavedWindowRecord[] | null;
  };
  return state.savedWindows ?? [];
}

interface RestoreSnapshot {
  readonly userData: string;
  readonly restoredMains: number;
}

async function establishRestoreSnapshot(): Promise<RestoreSnapshot> {
  if (appIsRunning()) quitAppCleanly();
  const launch = launchViaLaunchServices();
  await describingLaunchOnFailure(launch, () =>
    expect(() => {
      expect(appIsRunning(), `${APP_NAME}'s main process is not running`).toBe(true);
      expect(readAppWindowCount()).toBeGreaterThanOrEqual(1);
    }).toPass({ timeout: 60_000, intervals: [500] }),
  );
  await expectUpdaterOnUnreachableFeed(launch.since);
  quitAppCleanly();
  const userData = userDataOfLaunch(launch.since);
  const kinds = readSavedWindows(userData).map(({ kind }) => kind);
  expect(
    kinds.length,
    'the app saved no window at quit, so the restore under test would never be exercised',
  ).toBeGreaterThanOrEqual(1);
  expect(new Set(kinds)).toEqual(new Set(['main']));
  return { userData, restoredMains: kinds.length };
}

function expectAppListsWindows(count: number): void {
  expect(appIsRunning(), `${APP_NAME}'s main process is not running`).toBe(true);
  expect(readAppWindowCount(), `System Events window count for ${PRODUCT.appId}`).toBe(count);
}

async function openMissingFileSheet(missingFile: string, restoredMains: number): Promise<void> {
  const launch = launchViaLaunchServices(
    `${PRODUCT.protocolScheme}://open?file=${encodeURIComponent(missingFile)}`,
  );
  await describingLaunchOnFailure(launch, () =>
    expect(() => {
      expectAppListsWindows(restoredMains);
    }).toPass({ timeout: 30_000, intervals: [500] }),
  );
  await expectUpdaterOnUnreachableFeed(launch.since);
  await expect(() => {
    expect(readNativeSheets()).toEqual([
      {
        texts: ['Cannot open this file', `${missingFile}\n\nFile not found: ${missingFile}`],
        buttons: ['OK'],
      },
    ]);
  }).toPass({ timeout: 30_000, intervals: [500] });
}

test.describe('cold launch with an explicit target restores the saved windows first', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'Launch Services + Apple Events are macOS-only.');
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.skip(
    () => appIsRunning(),
    `${APP_NAME} is already running — a second launch takes the single-instance path and never restores saved windows.`,
  );

  let preexisting: ReadonlySet<number> = new Set();
  test.beforeEach(() => {
    preexisting = new Set(buildProcesses().map(({ pid }) => pid));
  });
  test.afterEach(async () => {
    await endWhatThisCaseStarted(preexisting);
  });

  test('a Quit Apple Event exits while the restored window shows the missing-file sheet', async () => {
    test.setTimeout(180_000);

    const missingDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cold-launch-missing-')));
    const missingFile = join(missingDir, 'missing.md');
    const runningMainProcesses = () =>
      buildProcesses().filter(({ command }) => MAIN_PROCESS.test(command));

    let bodyFailed = true;
    try {
      const snapshot = await establishRestoreSnapshot();
      await openMissingFileSheet(missingFile, snapshot.restoredMains);
      expect(runningMainProcesses()).toHaveLength(1);

      await test.step('Send the Quit Apple Event', () => {
        execFileSync(
          'osascript',
          [
            '-e',
            `ignoring application responses\n  tell application ${JSON.stringify(TARGET.appPath)} to quit\nend ignoring`,
          ],
          { stdio: 'pipe', timeout: QUIT_EXIT_WAIT_MS },
        );
      });
      await expect
        .poll(runningMainProcesses, {
          message:
            'the packaged app exits after a Quit Apple Event with the missing-file sheet open',
          timeout: QUIT_EXIT_WAIT_MS,
        })
        .toEqual([]);
      bodyFailed = false;
    } finally {
      try {
        if (runningMainProcesses().length > 0) {
          try {
            const [sheet] = readNativeSheets();
            if (sheet?.texts[1] === `${missingFile}\n\nFile not found: ${missingFile}`) {
              pressSheetButton('OK');
              await expect.poll(readNativeSheets).toEqual([]);
            }
          } catch (dismissError) {
            await attachCleanupFailure('cleanup sheet dismissal failure', dismissError);
          }
          await quitAppCleanlyAfter(bodyFailed);
        }
      } finally {
        rmSync(missingDir, { recursive: true, force: true });
      }
    }
  });

  test('a cold single-file open restores the saved windows, then opens the file in a window of its own', async () => {
    test.setTimeout(180_000);

    const loose = makeLooseFile();

    let bodyFailed = true;
    try {
      const snapshot = await establishRestoreSnapshot();

      const launch = launchViaLaunchServices(loose.file);
      await describingLaunchOnFailure(launch, () =>
        expect(() => {
          const spawned = readEphemeralServerLog(launch.since, loose.file);
          expect(readTestServerRepository(spawned.lockDir).port).toBe(spawned.port);
          expectAppListsWindows(snapshot.restoredMains + 1);
        }).toPass({ timeout: 60_000, intervals: [500] }),
      );

      const spawned = readEphemeralServerLog(launch.since, loose.file);
      const server = readTestServerRepository(spawned.lockDir);
      expect(server.port).toBe(spawned.port);
      await configureEphemeralGitRepositories(server.projectDir, server.apiOrigin);
      await expectUpdaterOnUnreachableFeed(launch.since);

      quitAppCleanly();
      const saved = readSavedWindows(snapshot.userData);
      expect(saved.filter(({ kind }) => kind === 'main')).toHaveLength(snapshot.restoredMains);
      expect(saved.flatMap((window) => (window.kind === 'lone-file' ? [window.path] : []))).toEqual(
        [loose.file],
      );
      bodyFailed = false;
    } finally {
      if (appIsRunning()) await quitAppCleanlyAfter(bodyFailed);
      rmSync(loose.dir, { recursive: true, force: true });
    }
  });

  test('a cold launch whose link opens no window lands on the windows it restores', async () => {
    test.setTimeout(180_000);

    const missingDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cold-launch-missing-')));
    const missingFile = join(missingDir, 'missing.md');

    let bodyFailed = true;
    try {
      const snapshot = await establishRestoreSnapshot();

      await openMissingFileSheet(missingFile, snapshot.restoredMains);
      pressSheetButton('OK');
      await expect(() => {
        expect(readNativeSheets()).toEqual([]);
      }).toPass({ timeout: 30_000, intervals: [500] });
      expectAppListsWindows(snapshot.restoredMains);
      bodyFailed = false;
    } finally {
      await quitAppCleanlyAfter(bodyFailed);
      rmSync(missingDir, { recursive: true, force: true });
    }
  });
});

test.describe('packaged single-file shared shell', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'The packaged single-file shell case runs in the macOS packaged lane.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a packaged single-file window keeps its shared header above cards through narrow selection', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(180_000);
    expect(statSync(TARGET.targetPath).isFile()).toBe(true);
    accessSync(TARGET.targetPath, constants.X_OK);
    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-single-file-shell-home-')));
    const loose = makeLooseFile();
    let app: ElectronApplication | null = null;
    let registered = false;
    const cleanupFailures: unknown[] = [];
    let startupHost: Awaited<ReturnType<typeof startPackagedBackgroundHost>> | undefined;

    const launchedAt = Date.now();
    try {
      const launch = desktopLaunchOptions({
        target: TARGET,
        args: [
          `--user-data-dir=${userDataDirFor(tmpHome)}`,
          `${PRODUCT.protocolScheme}://open?file=${encodeURIComponent(loose.file)}`,
        ],
        env: {
          ...process.env,
          ...homeEnv(tmpHome),
          OK_DESKTOP_E2E_SMOKE: '1',
        },
        mcpConsentMarker: 'spec-owned',
      });
      if (CLOUD_PRODUCT) {
        startupHost = await startPackagedBackgroundHost(TARGET, launch.env ?? {}, test.info());
        test.info().annotations.push({
          type: 'startup-host',
          description: 'Controlled background host for the temporary app home.',
        });
      }
      app = await electron.launch(launch);
      captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, loose.dir] });
      registered = true;
      let loneFile: Page | undefined;
      await expect
        .poll(
          async () => {
            for (const page of app?.windows() ?? []) {
              const kind = await page
                .evaluate(() => window.okDesktop?.windowKind)
                .catch(() => null);
              if (kind === 'lone-file') {
                loneFile = page;
                return true;
              }
            }
            return false;
          },
          { timeout: 60_000 },
        )
        .toBe(true);
      if (!loneFile) throw new Error('the lone-file window disappeared after becoming ready');
      const editor = loneFile;
      const consentSkip = editor.getByTestId('mcp-consent-skip');
      await expect(consentSkip).toBeVisible();
      await consentSkip.click();
      await expect(consentSkip).toBeHidden();

      const globalHeader = editor.locator('header[data-app-header]');
      const editorCard = editor.locator('[data-slot="pane-card"][data-pane="editor"]');
      const chatCard = editor.locator('[data-slot="pane-card"][data-pane="agents"]');
      const editorButton = globalHeader.getByTestId('header-pane-button-editor');
      const chatButton = globalHeader.getByTestId('header-pane-button-agents');
      const terminalButton = globalHeader.getByTestId('header-pane-button-terminal');
      await expect(globalHeader).toHaveCount(1);
      await expect(editorCard).toHaveAttribute('data-variant', 'card');
      await expect(chatCard).toBeHidden();
      await expect(chatButton).toHaveCount(0);
      await expect(editorCard.locator('header[data-editor-header]')).toContainText('standalone');
      await expect(
        editorCard.locator('header[data-editor-header] [data-doc-panel-toggle]'),
      ).toBeVisible();
      await expect(globalHeader.locator('[data-doc-panel-toggle]')).toHaveCount(0);
      await expect(terminalButton).toBeVisible();

      const winHandle = await app.browserWindow(editor);
      await winHandle.evaluate((win: unknown) => {
        (
          win as { setContentSize: (width: number, height: number, animate: boolean) => void }
        ).setContentSize(1000, 600, false);
      });
      await expect.poll(() => editor.evaluate(() => window.innerWidth)).toBe(1000);
      const panelHandle = editor.locator('[data-doc-panel-handle]');
      await panelHandle.hover();
      const handleBounds = await panelHandle.boundingBox();
      if (!handleBounds) throw new Error('the docked document panel has no resize handle');
      const handleY = handleBounds.y + handleBounds.height / 2;
      await editor.mouse.move(handleBounds.x + handleBounds.width / 2, handleY);
      await editor.mouse.down();
      await editor.mouse.move(handleBounds.x - 280, handleY, { steps: 8 });
      await editor.mouse.up();
      await expect
        .poll(async () => (await editor.locator('#doc-panel').boundingBox())?.width ?? 0)
        .toBeGreaterThan(500);
      await winHandle.evaluate((win: unknown) => {
        (
          win as { setContentSize: (width: number, height: number, animate: boolean) => void }
        ).setContentSize(767, 600, false);
      });
      await expect.poll(() => editor.evaluate(() => window.innerWidth)).toBe(767);
      await expect(editor.locator('#doc-panel')).toBeHidden();
      await editorCard.locator('header[data-editor-header] [data-doc-panel-toggle]').click();
      const informationCover = editor.locator('[data-doc-panel-cover]');
      await expect(informationCover).toBeVisible();
      await expect(informationCover.getByRole('heading', { name: 'Outline' })).toBeVisible();
      for (const label of ['Outline', 'Links', 'Graph', 'Timeline', 'Comments']) {
        await expect(informationCover.getByRole('tab', { name: label })).toHaveCount(0);
      }
      await editor.locator('[data-doc-panel-back]').click();
      await expect(editorCard).toBeVisible();
      await terminalButton.click();
      await expect(terminalButton).toHaveAttribute('aria-pressed', 'true');
      await expect(editorCard).toBeHidden();
      await expect(
        editor.locator('[data-slot="pane-card"][data-pane="terminal"]:visible'),
      ).toHaveCount(1);
      const terminalStatus = editor.locator(
        'section[aria-label="Terminal"]:visible [data-terminal-status]',
      );
      await expect(terminalStatus).toHaveAttribute('data-terminal-status', 'running');
      await waitForShellReady(
        () => readVisibleTerminalText(editor),
        (command) => typeInVisibleTerminal(editor, command),
      );
      const initialSessions = await editor.evaluate(() => window.okDesktop?.terminal.list());
      expect(initialSessions).toHaveLength(1);
      const ptyId = initialSessions?.[0]?.ptyId;
      expect(ptyId).toBeTruthy();
      const shell = terminalSmokeShellCommands();
      await typeInVisibleTerminal(
        editor,
        shell.setEnvironment('OK_SINGLE_FILE_SHELL', 'OK_SINGLE_FILE_SURVIVED_684'),
      );
      await typeInVisibleTerminal(editor, shell.readEnvironment('OK_SINGLE_FILE_SHELL', 'before'));
      await expect
        .poll(() => readVisibleTerminalText(editor))
        .toContain('before=[OK_SINGLE_FILE_SURVIVED_684]');
      const waitingPath = join(loose.dir, 'single-file-terminal-waiting');
      const releasePath = join(loose.dir, 'single-file-terminal-release');
      const acknowledgementPath = join(loose.dir, 'single-file-terminal-completed');
      await typeInVisibleTerminal(
        editor,
        shell.waitForFileThenOutput(
          releasePath,
          waitingPath,
          acknowledgementPath,
          'OK_SINGLE_FILE_WAITING_684',
        ),
      );
      await expect.poll(() => existsSync(waitingPath)).toBe(true);
      await editorButton.click();
      await expect(editorCard).toBeVisible();
      await expect(terminalStatus).toBeHidden();
      writeFileSync(releasePath, 'OK_SINGLE_FILE_COMPLETED_684\n');
      await expect.poll(() => existsSync(acknowledgementPath)).toBe(true);
      expect(readFileSync(acknowledgementPath, 'utf8')).toContain('OK_SINGLE_FILE_COMPLETED_684');
      expect((await editor.evaluate(() => window.okDesktop?.terminal.list()))?.[0]?.ptyId).toBe(
        ptyId,
      );
      await expect(editorCard).toBeVisible();
      await expect(
        editor.locator('[data-slot="pane-card"][data-pane="terminal"]:visible'),
      ).toHaveCount(0);
      expect((await editor.evaluate(() => window.okDesktop?.terminal.list()))?.[0]?.ptyId).toBe(
        ptyId,
      );
      expect(await editor.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );

      await winHandle.evaluate((win: unknown) => {
        (
          win as { setContentSize: (width: number, height: number, animate: boolean) => void }
        ).setContentSize(720, 480, false);
      });
      await expect.poll(() => editor.evaluate(() => window.innerWidth)).toBe(720);
      await expect(editorButton).toBeVisible();
      await expect(chatButton).toHaveCount(0);
      await expect(terminalButton).toBeVisible();
      await expect(editorCard).toBeVisible();
      expect(await editor.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );

      await winHandle.evaluate((win: unknown) => {
        (
          win as { setContentSize: (width: number, height: number, animate: boolean) => void }
        ).setContentSize(900, 600, false);
      });
      await expect.poll(() => editor.evaluate(() => window.innerWidth)).toBe(900);
      await expect(editorCard).toBeVisible();
      await expect(chatCard).toBeHidden();
      await terminalButton.click();
      await expect(terminalStatus).toHaveAttribute('data-terminal-status', 'running');
      expect((await editor.evaluate(() => window.okDesktop?.terminal.list()))?.[0]?.ptyId).toBe(
        ptyId,
      );
      await expect
        .poll(() => readVisibleTerminalText(editor))
        .toContain('OK_SINGLE_FILE_COMPLETED_684');
      await typeInVisibleTerminal(editor, shell.readEnvironment('OK_SINGLE_FILE_SHELL', 'after'));
      await expect
        .poll(() => readVisibleTerminalText(editor))
        .toContain('after=[OK_SINGLE_FILE_SURVIVED_684]');
      await expect(globalHeader).toHaveCount(1);
      await expectUpdaterOnUnreachableFeed(launchedAt, bootLogDirFor(tmpHome, TARGET));
    } catch (error) {
      await startupHost?.attachDiagnostics().catch((attachmentError: unknown) => {
        console.warn('Controlled startup diagnostics could not be attached', attachmentError);
      });
      throw error;
    } finally {
      if (app) {
        const proc = captureAppProcess(app);
        void app.close().catch(() => undefined);
        await closeAppBounded(proc, { gracefulMs: 5_000 }).catch((error: unknown) => {
          console.warn('The fixture will retry incomplete app cleanup', error);
        });
      }
      try {
        await startupHost?.close();
      } catch (cleanupError) {
        console.error('Controlled startup owner cleanup failed', cleanupError);
        cleanupFailures.push(cleanupError);
      }
      if (!registered) {
        if ((startupHost !== undefined || !CLOUD_PRODUCT) && cleanupFailures.length === 0)
          rmSync(tmpHome, { recursive: true, force: true });
        rmSync(loose.dir, { recursive: true, force: true });
      }
    }
    if (cleanupFailures.length > 0)
      throw new AggregateError(cleanupFailures, 'Controlled startup owner cleanup failed');
  });
});

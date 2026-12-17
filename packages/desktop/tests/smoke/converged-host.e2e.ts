import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot, localBrainsFolder } from '@inkeep/openknowledge-core/brain-discovery';
import { brainLocatorFileName } from '@inkeep/openknowledge-core/constants/product';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { lockServesV1BrainFamilies } from '@inkeep/openknowledge-server/server-discovery';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ElectronApplication, Page } from '@playwright/test';
import WebSocket from 'ws';
import { z } from 'zod';
import { wrapperPathInBundle } from '../../src/main/bundle-paths.ts';
import { findEphemeralTestBrain } from '../support/git-fixture.test-helper.ts';
import { seedExistingBrain, smokeDesktopProductName } from './_helpers/app-product';
import { seedAppState } from './_helpers/app-state';
import { localBrainShownAt, openFolderInWindow } from './_helpers/brain-window';
import { builtVariant } from './_helpers/desktop-target';
import {
  captureAppProcess,
  closeAppsThenAwaitServerRelease,
  DETACHED_SERVER_RELEASE_BOUND_MS,
} from './_helpers/electron-cleanup';
import {
  desktopLaunchOptions,
  localHostSandboxEnv,
  resolveDesktopTarget,
  type SmokeLaunchEnv,
  sandboxStateRoot,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { readBootLog, waitForWindowByMode } from './_helpers/launch-readiness';
import { createBrain, openFolderAsBrain, pickedFoldersEnv } from './_helpers/local-brains';
import { loneFileSessionOf, waitForLoneFileWindowAt } from './_helpers/lone-file-window';
import { attachServerLogEvents } from './_helpers/main-log';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import {
  nativeDialogsShown,
  openedFiles,
  recordNativeDialogsSeenByARefusal,
  recordOpenedPaths,
} from './_helpers/os-handoff-recorders';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { personalSettingsPath } from './_helpers/personal-settings.test-helper';
import {
  homeEnv,
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { seedFiles } from './_helpers/seed-files';
import { editorBody, openBrainDocument } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { recordToasts, toastsShown } from './_helpers/toasts';

const TARGET = resolveDesktopTarget({ requirePackaged: true });
const PRODUCT = smokeDesktopProductName(TARGET);

const SEEDED_NOTE = '# Note\n\nSeeded prose on the store-backed host.\n';

const lockSchema = z.object({
  capabilities: z.array(z.string()).optional(),
  pid: z.number().int(),
  port: z.number().int(),
  url: z.string().optional(),
});

type ServerLockReading = z.infer<typeof lockSchema>;

const servedDocumentSchema = z.object({ content: z.string() });

interface SandboxHome {
  readonly home: string;
  readonly userDataDir: string;
}

interface RecentBrain {
  readonly path: string;
  readonly name: string;
}

interface SandboxHomeOptions {
  readonly lastOpenedProject?: string;
  readonly recentProjects?: readonly RecentBrain[];
}

function seedSandboxHome(prefix: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), `ok-converged-${prefix}-`)));
  const file = personalSettingsPath(home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'updates: {mode: manual}\n');
  return home;
}

function writeAppState(home: string, options: SandboxHomeOptions = {}): SandboxHome {
  const userDataDir = userDataDirFor(home);
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(
    join(userDataDir, 'state.json'),
    JSON.stringify({
      recentProjects: (options.recentProjects ?? []).map((brain) => ({
        ...brain,
        lastOpenedAt: new Date().toISOString(),
      })),
      recentFiles: [],
      lastOpenedProject: options.lastOpenedProject ?? null,
      pendingWindowRestore: null,
      versionPendingInstall: null,
      lastSeenVersion: null,
      lastSuccessfulCheckAt: null,
      stuckHintShown: false,
    }),
  );
  seedMcpConsentComplete(home);
  return { home, userDataDir };
}

function seedFreshSandbox(prefix: string): SandboxHome {
  const home = seedSandboxHome(prefix);
  const userDataDir = userDataDirFor(home);
  seedAppState(userDataDir, {});
  seedMcpConsentComplete(home);
  return { home, userDataDir };
}

function seedBrain(home: string, name: string): string {
  const brainDir = join(home, name);
  seedExistingBrain(brainDir, home);
  writeFileSync(join(brainDir, 'note.md'), SEEDED_NOTE);
  return brainDir;
}

function seedNotesFolder(prefix: string): { sandbox: SandboxHome; projectDir: string } {
  const sandbox = seedFreshSandbox(prefix);
  const brainDir = join(sandbox.home, 'notes');
  mkdirSync(brainDir);
  writeFileSync(join(brainDir, 'note.md'), SEEDED_NOTE);
  return { sandbox, projectDir: brainDir };
}

function seedLooseFiles(home: string, files: Readonly<Record<string, string>>): string {
  const loose = join(home, 'loose');
  seedFiles(loose, files);
  return loose;
}

function linkInNote(editor: Page, href: string) {
  return editorBody(editor).getByRole('link', { name: `Link: ${href}`, exact: true });
}

function launch(
  sandbox: SandboxHome,
  options: { args?: string[]; env?: SmokeLaunchEnv } = {},
): Promise<ElectronApplication> {
  return launchDesktopInHome(
    sandbox.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${sandbox.userDataDir}`, ...(options.args ?? [])],
      env: { ...homeEnv(sandbox.home), OK_DESKTOP_E2E_SMOKE: '1', ...options.env },
      localHostSandbox: true,
    }),
  );
}

function brainLocalDir(brainDir: string, home: string): string {
  return join(brainStateRoot(brainDir, home), OPENKNOWLEDGE_DIR, LOCAL_DIR);
}

function serverLockPath(brainDir: string, home: string): string {
  return join(brainLocalDir(brainDir, home), 'server.lock');
}

function ephemeralServerLockPath(ownedTempDir: string, apiOrigin: string): string {
  const brainDir = findEphemeralTestBrain(ownedTempDir, apiOrigin);
  return join(brainDir, OPENKNOWLEDGE_DIR, LOCAL_DIR, 'server.lock');
}

function readServerLockFile(lockPath: string): ServerLockReading | undefined {
  if (!existsSync(lockPath)) return undefined;
  const parsed = lockSchema.safeParse(JSON.parse(readFileSync(lockPath, 'utf8')));
  return parsed.success ? parsed.data : undefined;
}

async function expectStoreBackedHost(lockPath: string): Promise<ServerLockReading> {
  let lock: ServerLockReading | undefined;
  await expect
    .poll(
      () => {
        lock = readServerLockFile(lockPath);
        return lock !== undefined;
      },
      { timeout: 30_000, message: `no readable server lock appeared at ${lockPath}` },
    )
    .toBe(true);
  if (lock === undefined) throw new Error(`the server lock at ${lockPath} vanished after the poll`);
  const host = lockServesV1BrainFamilies(lock) ? 'store-backed' : 'node-server';
  expect(host, `the host the server lock at ${lockPath} names`).toBe('store-backed');
  return lock;
}

async function readBrainId(brainDir: string, home: string): Promise<string> {
  const locatorPath = join(brainLocalDir(brainDir, home), brainLocatorFileName(PRODUCT));
  await expect
    .poll(() => existsSync(locatorPath), {
      timeout: 30_000,
      message: `no project locator appeared at ${locatorPath}`,
    })
    .toBe(true);
  const locator: { projectId: string } = JSON.parse(readFileSync(locatorPath, 'utf8'));
  return locator.projectId;
}

function brainDatabase(home: string, brainId: string): string {
  return join(localBrainsFolder(sandboxStateRoot(home)), brainId, 'project.sqlite');
}

async function readServedDocument(origin: string, documentPath: string): Promise<string> {
  const response = await fetch(
    `${origin}/v1/brains/local/documents/content?path=${encodeURIComponent(`${documentPath}.md`)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return servedDocumentSchema.parse(JSON.parse(body)).content;
}

function readDisk(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

async function typeAtEnd(editor: Page, text: string): Promise<void> {
  const body = editorBody(editor);
  await body.click();
  await editor.keyboard.press('ControlOrMeta+End');
  await editor.keyboard.type(text);
  await expect(body).toContainText(text, { timeout: 10_000 });
}

interface NotesOnHost {
  readonly editor: Page;
  readonly brainId: DeviceBrainId;
  readonly host: ServerLockReading;
}

async function openNotesOnStoreBackedHost(
  app: ElectronApplication,
  brainDir: string,
  home: string,
): Promise<NotesOnHost> {
  const editor = await waitForWindowByMode(app, 'main');
  const opened = await openFolderInWindow(editor, brainDir);
  const lockPath = serverLockPath(brainDir, home);
  const host = await expectStoreBackedHost(lockPath);
  expect(
    new URL(opened.origin).port,
    `the window opened a brain on another server than the one the lock at ${lockPath} names`,
  ).toBe(String(host.port));
  await openBrainDocument(editor, storedDocumentPath('note.md'));
  return { editor, brainId: opened.brainId, host };
}

async function restoredNotes(app: ElectronApplication, brainId: DeviceBrainId): Promise<Page> {
  const editor = await waitForWindowByMode(app, 'main');
  await expect
    .poll(() => localBrainShownAt(editor.url()), {
      timeout: 30_000,
      message: 'the relaunched app never brought its window back to the brain it showed at quit',
    })
    .toBe(brainId);
  await openBrainDocument(editor, storedDocumentPath('note.md'));
  return editor;
}

async function holdHostServing(lock: ServerLockReading): Promise<WebSocket> {
  const origin = lock.url ?? `http://127.0.0.1:${lock.port}`;
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/collab/keepalive`);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return socket;
}

function packagedCliWrapper(execPath: string): string {
  const wrapper = wrapperPathInBundle(execPath);
  return process.platform === 'win32'
    ? win32.join(win32.dirname(wrapper), `${builtVariant().cliCommandName}.cmd`)
    : wrapper;
}

async function okMcpCommand(
  app: ElectronApplication,
): Promise<{ command: string; args: string[] }> {
  const { execPath, resourcesPath } = await app.evaluate(() => ({
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
  }));
  if (PRODUCT === 'cloud') return { command: packagedCliWrapper(execPath), args: ['mcp'] };
  return {
    command: execPath,
    args: [
      join(
        resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        '@inkeep',
        'openknowledge',
        'dist',
        'cli.mjs',
      ),
      'mcp',
    ],
  };
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

const homesByTest = new Map<string, string>();

function register(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  app: ElectronApplication,
  home: string,
  cleanup = true,
): void {
  homesByTest.set(test.info().testId, home);
  captureStderrFor(app, { home, cleanupDirs: cleanup ? [home] : [] });
}

function failureCode(error: unknown): string {
  return (
    (error as NodeJS.ErrnoException).code ??
    (error instanceof Error ? error.message : String(error))
  );
}

test.describe('the packaged app on the store-backed local host', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test.afterEach(async () => {
    const testInfo = test.info();
    const home = homesByTest.get(testInfo.testId);
    homesByTest.delete(testInfo.testId);
    if (home === undefined) return;
    const unreadable: string[] = [];
    if (testInfo.status === 'passed') {
      const { dir, lines, unreadableFiles } = readBootLog(home);
      for (const file of unreadableFiles) unreadable.push(`app boot log ${join(dir, file)}`);
      if (lines.length > 0)
        try {
          await testInfo.attach('app-boot-log', {
            body: lines.join('\n'),
            contentType: 'text/plain',
          });
        } catch (error) {
          console.warn(`[converged-host] could not attach the app boot log: ${failureCode(error)}`);
        }
      await attachServerLogEvents(testInfo, [home]);
    }
    const cliLog = readBootLog(home, 'cli.');
    for (const file of cliLog.unreadableFiles) unreadable.push(`cli log ${join(cliLog.dir, file)}`);
    if (cliLog.lines.length > 0)
      try {
        await testInfo.attach('cli-log', {
          body: cliLog.lines.join('\n'),
          contentType: 'text/plain',
        });
      } catch (error) {
        console.warn(`[converged-host] could not attach the CLI log: ${failureCode(error)}`);
      }
    if (unreadable.length === 0) return;
    const summary = unreadable.map((entry) => `Unreadable: ${entry}`).join('\n');
    try {
      await testInfo.attach('unreadable logs', { body: summary, contentType: 'text/plain' });
    } catch (error) {
      console.warn(
        `[converged-host] could not attach the unreadable logs: ${failureCode(error)}\n${summary}`,
      );
    }
  });

  test('creates a brain the store-backed host serves', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const sandbox = seedFreshSandbox('create');
    const parent = join(sandbox.home, 'projects');
    mkdirSync(parent, { recursive: true });
    const brainDir = join(parent, 'CreatedProject');

    const app = await launch(sandbox);
    register(captureStderrFor, app, sandbox.home);
    const main = await waitForWindowByMode(app, 'main');
    const created = await createBrain(main, {
      parent,
      name: 'CreatedProject',
      initialName: 'CreatedProject',
      editors: [],
    });
    if (created.kind !== 'ready') {
      throw new Error(`creating the brain answered ${JSON.stringify(created)}`);
    }

    await expectStoreBackedHost(serverLockPath(brainDir, sandbox.home));
    expect(await readBrainId(brainDir, sandbox.home)).toBe(created.brainId);
    expect(existsSync(brainDatabase(sandbox.home, created.brainId))).toBe(true);
  });

  test('imports an existing folder of Markdown into a brain the store-backed host serves', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const sandbox = seedFreshSandbox('import');
    const folder = join(sandbox.home, 'existing-notes');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'welcome.md'), '# Welcome\n\nImported prose.\n');

    const app = await launch(sandbox, { env: pickedFoldersEnv(folder) });
    register(captureStderrFor, app, sandbox.home);
    const main = await waitForWindowByMode(app, 'main');
    const opened = await openFolderAsBrain(main);
    if (opened.kind !== 'ready') {
      throw new Error(`opening the folder answered ${JSON.stringify(opened)}`);
    }

    await expectStoreBackedHost(serverLockPath(folder, sandbox.home));
    expect(await readBrainId(folder, sandbox.home)).toBe(opened.brainId);
    expect(existsSync(brainDatabase(sandbox.home, opened.brainId))).toBe(true);
    expect(await readServedDocument(opened.origin, 'welcome')).toContain('Imported prose.');
  });

  test('saves an edit typed in the editor to the Markdown file', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { sandbox, projectDir: brainDir } = seedNotesFolder('edit');
    const app = await launch(sandbox, { env: pickedFoldersEnv(brainDir) });
    register(captureStderrFor, app, sandbox.home);
    const { editor } = await openNotesOnStoreBackedHost(app, brainDir, sandbox.home);

    const typed = ' Typed through the store-backed host.';
    await typeAtEnd(editor, typed);
    await expect
      .poll(() => readDisk(join(brainDir, 'note.md')), {
        timeout: 15_000,
        message: 'the typed text never reached note.md',
      })
      .toContain(typed.trim());
  });

  test('keeps an edit across an app and host restart', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { sandbox, projectDir: brainDir } = seedNotesFolder('restart');
    const first = await launch(sandbox, { env: pickedFoldersEnv(brainDir) });
    register(captureStderrFor, first, sandbox.home, false);
    const {
      editor: firstEditor,
      brainId,
      host: firstHost,
    } = await openNotesOnStoreBackedHost(first, brainDir, sandbox.home);
    const typed = ' Written before the restart.';
    await typeAtEnd(firstEditor, typed);
    await expect
      .poll(() => readDisk(join(brainDir, 'note.md')), { timeout: 15_000 })
      .toContain(typed.trim());

    void first.close().catch(() => undefined);
    const released = await closeAppsThenAwaitServerRelease(
      [captureAppProcess(first)],
      [brainDir, sandbox.home],
      { gracefulMs: 5_000 },
    );
    expect(
      released.survivors,
      `the first host still held the project ${DETACHED_SERVER_RELEASE_BOUND_MS} ms after the app quit`,
    ).toEqual([]);
    expect(
      released.unclosed.map((error) => error.message),
      'the first app never closed, so the relaunch would fail requestSingleInstanceLock',
    ).toEqual([]);

    const second = await launch(sandbox);
    register(captureStderrFor, second, sandbox.home);
    const secondEditor = await restoredNotes(second, brainId);
    await expect
      .poll(
        () => readServerLockFile(serverLockPath(brainDir, sandbox.home))?.pid ?? firstHost.pid,
        {
          timeout: 30_000,
          message: `the relaunched app never wrote a lock naming a host other than pid ${firstHost.pid}`,
        },
      )
      .not.toBe(firstHost.pid);
    await expectStoreBackedHost(serverLockPath(brainDir, sandbox.home));
    await expect(editorBody(secondEditor)).toContainText(typed.trim(), { timeout: 30_000 });
  });

  test('attaches a relaunched app to the host the last app left serving', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { sandbox, projectDir: brainDir } = seedNotesFolder('reattach');
    const first = await launch(sandbox, { env: pickedFoldersEnv(brainDir) });
    register(captureStderrFor, first, sandbox.home, false);
    const {
      editor: firstEditor,
      brainId,
      host,
    } = await openNotesOnStoreBackedHost(first, brainDir, sandbox.home);
    const typed = ' Written before the app quit.';
    await typeAtEnd(firstEditor, typed);
    await expect
      .poll(() => readDisk(join(brainDir, 'note.md')), { timeout: 15_000 })
      .toContain(typed.trim());

    const holder = await holdHostServing(host);
    try {
      const firstProcess = first.process();
      void first.close().catch(() => undefined);
      await expect
        .poll(() => firstProcess.exitCode !== null || firstProcess.signalCode !== null, {
          timeout: 30_000,
          message:
            'the first app never exited, so the relaunch could not take the single-instance lock',
        })
        .toBe(true);

      const second = await launch(sandbox);
      register(captureStderrFor, second, sandbox.home);
      const secondEditor = await restoredNotes(second, brainId);
      expect(
        readServerLockFile(serverLockPath(brainDir, sandbox.home))?.pid,
        'the relaunched app replaced the host instead of attaching to it',
      ).toBe(host.pid);
      await expect(editorBody(secondEditor)).toContainText(typed.trim(), { timeout: 30_000 });
    } finally {
      holder.close();
    }
  });

  test('shows an edit made to the file on disk', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { sandbox, projectDir: brainDir } = seedNotesFolder('external-edit');
    const app = await launch(sandbox, { env: pickedFoldersEnv(brainDir) });
    register(captureStderrFor, app, sandbox.home);
    const { editor } = await openNotesOnStoreBackedHost(app, brainDir, sandbox.home);
    await expect(editorBody(editor)).toContainText('Seeded prose', { timeout: 30_000 });

    writeFileSync(join(brainDir, 'note.md'), '# Note\n\nRewritten outside the app.\n');
    await expect(editorBody(editor)).toContainText('Rewritten outside the app.', {
      timeout: 30_000,
    });
    await expect(editorBody(editor)).not.toContainText('Seeded prose');
  });

  test('lets `ok mcp` discover the store-backed host that serves the brain', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const sandbox = seedFreshSandbox('mcp');
    const brainDir = seedBrain(sandbox.home, 'notes');
    const app = await launch(sandbox, { env: pickedFoldersEnv(brainDir) });
    register(captureStderrFor, app, sandbox.home);
    const main = await waitForWindowByMode(app, 'main');
    const opened = await openFolderAsBrain(main);
    if (opened.kind !== 'ready') {
      throw new Error(`opening the folder answered ${JSON.stringify(opened)}`);
    }
    const before = await expectStoreBackedHost(serverLockPath(brainDir, sandbox.home));

    const { command, args } = await okMcpCommand(app);
    const env = { ...process.env, ...homeEnv(sandbox.home) };
    const transport = new StdioClientTransport({
      command,
      args,
      cwd: brainDir,
      env: stringEnv({ ...env, ...localHostSandboxEnv(env), ELECTRON_RUN_AS_NODE: '1' }),
    });
    const client = new Client({ name: 'ok-converged-smoke', version: '0.0.0' });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain('exec');
      const read = (await client.callTool({
        name: 'exec',
        arguments:
          PRODUCT === 'cloud'
            ? { command: 'cat note.md' }
            : { command: 'cat note.md', cwd: brainDir },
      })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      const raw = JSON.stringify(read);
      const output = (read.content ?? []).map((part) => part.text ?? '').join('\n');
      expect(read.isError ?? false, raw).toBe(false);
      expect(output, raw).toContain('Seeded prose on the store-backed host.');
    } finally {
      await client.close().catch(() => {});
    }

    const after = readServerLockFile(serverLockPath(brainDir, sandbox.home));
    expect({ pid: after?.pid, port: after?.port }).toEqual({ pid: before.pid, port: before.port });
  });

  test.describe('single-file open', () => {
    test.describe.configure({ retries: 0 });

    test('opens a standalone Markdown file on the store-backed host', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const home = seedSandboxHome('single-file');
      const sandbox = writeAppState(home);
      const notesDir = join(home, 'loose');
      mkdirSync(notesDir);
      const filePath = join(notesDir, 'standalone.md');
      writeFileSync(filePath, '# Standalone note\n\nOpened on its own.\n');

      const app = await launch(sandbox, { env: { TMPDIR: home, TMP: home, TEMP: home } });
      register(captureStderrFor, app, home);
      await waitForWindowByMode(app, 'main');
      await app.evaluate(({ app: electronApp }, file) => {
        electronApp.emit('open-file', { preventDefault() {} }, file);
      }, filePath);

      const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
      const session = await loneFileSessionOf(editor);
      await expectStoreBackedHost(ephemeralServerLockPath(home, session.origin));
      await expect(editor.getByRole('heading', { name: 'Standalone note' })).toBeVisible({
        timeout: 30_000,
      });

      const globalHeader = editor.locator('header[data-app-header]');
      const editorCard = editor.locator('[data-slot="pane-card"][data-pane="editor"]');
      await expect(globalHeader).toHaveCount(1);
      await expect(editorCard.locator('header[data-editor-header]')).toContainText('standalone');
      await expect(editor.locator('[data-slot="pane-card"][data-pane="agents"]')).toBeHidden();
      await expect(globalHeader.getByTestId('header-pane-button-agents')).toHaveCount(0);
      await expect(globalHeader.getByTestId('header-pane-button-terminal')).toBeVisible();

      const winHandle = await app.browserWindow(editor);
      const resize = (width: number) =>
        winHandle.evaluate((win: unknown, size: number) => {
          (
            win as { setContentSize: (width: number, height: number, animate: boolean) => void }
          ).setContentSize(size, 600, false);
        }, width);
      await resize(1000);
      await expect.poll(() => editor.evaluate(() => window.innerWidth)).toBe(1000);
      const panelToggle = editorCard.locator('header[data-editor-header] [data-doc-panel-toggle]');
      const docPanelHandle = editor.locator('[data-doc-panel-handle]');
      if ((await panelToggle.getAttribute('aria-expanded')) === 'true') await panelToggle.click();
      await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(docPanelHandle).toBeHidden();
      expect(await docPanelHandle.boundingBox()).toBeNull();
      await panelToggle.click();
      await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
      await expect(docPanelHandle).toBeVisible();
      const handleBounds = await docPanelHandle.boundingBox();
      if (!handleBounds) throw new Error('the docked document panel has no resize handle');
      const handleY = handleBounds.y + handleBounds.height / 2;
      await editor.mouse.move(handleBounds.x + handleBounds.width / 2, handleY);
      await editor.mouse.down();
      await editor.mouse.move(handleBounds.x - 280, handleY, { steps: 8 });
      await editor.mouse.up();
      await expect
        .poll(async () => (await editor.locator('#doc-panel').boundingBox())?.width ?? 0)
        .toBeGreaterThan(500);
      await resize(767);
      await expect.poll(() => editor.evaluate(() => window.innerWidth)).toBe(767);
      await expect(editor.locator('#doc-panel')).toBeHidden();
      await panelToggle.click();
      const informationCover = editor.locator('[data-doc-panel-cover]');
      await expect(informationCover).toBeVisible();
      await expect(informationCover.getByText('Standalone note')).toBeVisible();
      await expect(informationCover.getByRole('heading', { name: 'Outline' })).toBeVisible();
      for (const label of ['Outline', 'Links', 'Graph', 'Timeline', 'Comments']) {
        await expect(informationCover.getByRole('tab', { name: label })).toHaveCount(0);
      }
      await editor.locator('[data-doc-panel-back]').click();
      await expect(editorCard).toBeVisible();

      const typed = ' Typed into the single file on the store-backed host.';
      await typeAtEnd(editor, typed);
      await expect
        .poll(() => readDisk(filePath), {
          timeout: 15_000,
          message: 'the typed text never reached standalone.md',
        })
        .toContain(typed.trim());
      expect(existsSync(join(notesDir, OPENKNOWLEDGE_DIR))).toBe(false);
    });

    test('opens a linked Markdown file in a second single-file window and leaves the first on its note', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const home = seedSandboxHome('single-file-md-link');
      const sandbox = writeAppState(home);
      const loose = seedLooseFiles(home, {
        'trip-notes.md': '# Trip notes\n\nPack from the [packing list](packing-list.md).\n',
        'packing-list.md': '# Packing list\n\nSocks and a rain jacket.\n',
        'checklist.txt': 'Not a note.\n',
      });

      const app = await launch(sandbox, { env: { TMPDIR: home, TMP: home, TEMP: home } });
      register(captureStderrFor, app, home);
      await waitForWindowByMode(app, 'main');
      await app.evaluate(
        ({ app: electronApp }, file) => {
          electronApp.emit('open-file', { preventDefault() {} }, file);
        },
        join(loose, 'trip-notes.md'),
      );
      const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
      const session = await loneFileSessionOf(editor);
      await expectStoreBackedHost(ephemeralServerLockPath(home, session.origin));
      await expect(editor.getByRole('heading', { name: 'Trip notes' })).toBeVisible({
        timeout: 30_000,
      });
      const dialogsBefore = await recordNativeDialogsSeenByARefusal(
        app,
        join(loose, 'checklist.txt'),
        { timeout: 15_000 },
      );
      const address = editor.url();

      await linkInNote(editor, 'packing-list.md').click();

      const opened = await waitForLoneFileWindowAt(app, join(loose, 'packing-list.md'), {
        timeout: 45_000,
      });
      expect(opened, 'the link opened its file in the window that showed the link').not.toBe(
        editor,
      );
      await expect(opened.getByRole('heading', { name: 'Packing list' })).toBeVisible({
        timeout: 30_000,
      });
      await expect(editor.getByRole('heading', { name: 'Trip notes' })).toBeVisible();
      expect(editor.url()).toBe(address);
      expect((await nativeDialogsShown(app)).slice(dialogsBefore)).toEqual([]);
    });

    test('hands linked attachments to the OS and refuses a blocklisted file with a message', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const home = seedSandboxHome('single-file-attachment-links');
      const sandbox = writeAppState(home);
      const loose = seedLooseFiles(home, {
        'notes/trip-notes.md':
          '# Trip notes\n\nThe [photo](photo.jpg) from the trail.\n\nThe [cover](../cover.png) for the album.\n\nThe [setup](setup.command) script.\n',
        'notes/photo.jpg': 'not really a photo',
        'cover.png': 'not really a cover',
        'notes/setup.command': 'echo never run\n',
        'notes/checklist.txt': 'Not a note.\n',
      });
      const notesDir = join(loose, 'notes');
      const photo = realpathSync.native(join(notesDir, 'photo.jpg'));
      const cover = realpathSync.native(join(loose, 'cover.png'));

      const app = await launch(sandbox, { env: { TMPDIR: home, TMP: home, TEMP: home } });
      register(captureStderrFor, app, home);
      await waitForWindowByMode(app, 'main');
      await app.evaluate(
        ({ app: electronApp }, file) => {
          electronApp.emit('open-file', { preventDefault() {} }, file);
        },
        join(notesDir, 'trip-notes.md'),
      );
      const editor = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
      const session = await loneFileSessionOf(editor);
      await expectStoreBackedHost(ephemeralServerLockPath(home, session.origin));
      await expect(editor.getByRole('heading', { name: 'Trip notes' })).toBeVisible({
        timeout: 30_000,
      });
      await recordOpenedPaths(app);
      await recordToasts(editor);
      const dialogsBefore = await recordNativeDialogsSeenByARefusal(
        app,
        join(notesDir, 'checklist.txt'),
        { timeout: 15_000 },
      );
      const address = editor.url();

      await linkInNote(editor, 'photo.jpg').click();
      await expect
        .poll(() => openedFiles(app), {
          timeout: 15_000,
          message: 'the photo link handed nothing, or more than its file, to the OS',
        })
        .toEqual([photo]);
      expect(editor.url()).toBe(address);

      await linkInNote(editor, '../cover.png').click();
      await expect
        .poll(() => openedFiles(app), {
          timeout: 15_000,
          message: 'the link to a file beside the note folder handed nothing, or more, to the OS',
        })
        .toEqual([photo, cover]);
      expect(editor.url()).toBe(address);

      await linkInNote(editor, 'setup.command').click();
      await expect
        .poll(() => toastsShown(editor), {
          timeout: 15_000,
          message: 'the blocklisted file showed no message',
        })
        .toContain("setup.command can't be opened from here.");
      expect(await openedFiles(app)).toEqual([photo, cover]);
      expect(editor.url()).toBe(address);
      expect((await nativeDialogsShown(app)).slice(dialogsBefore)).toEqual([]);
    });
  });
});

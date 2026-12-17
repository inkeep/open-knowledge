import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  OkDesktopBridge,
  OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Page } from '@playwright/test';
import { clickAppMenuItem } from './_helpers/app-menu';
import { smokeUserHomeDir } from './_helpers/app-product';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  localBrainShownAt,
  type OpenedBrain,
  openFolderInWindow,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import {
  registerAttachmentAgent,
  seedAttachmentAgent,
} from './_helpers/chat-attachments.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { closeAppForRelaunch } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  reportedWorkingDirectory,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';

const TARGET = resolveDesktopTarget();

const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seed(prefix: string): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-notewin-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-notewin-${prefix}-proj-`)));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  writeFileSync(join(brainDir, SECOND_PATH), '# Second\n\nAnother document.\n');
  seedTerminalShellProfiles(tmpHome, { posixRestrictPath: true });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir: brainDir };
}

function launchApp(s: Seed, extraEnv: Record<string, string> = {}): Promise<ElectronApplication> {
  return launchDesktopInHome(
    s.tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...terminalSmokeEnvironment(s.tmpHome, { restrictPath: true }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        ...pickedFoldersEnv(s.projectDir),
        ...extraEnv,
      },
    }),
  );
}

interface ShownBrain {
  readonly editor: Page;
  readonly opened: OpenedBrain;
}

async function showBrain(app: ElectronApplication, s: Seed): Promise<ShownBrain> {
  const editor = await waitForWindowByMode(app, 'main');
  const opened = await openFolderInWindow(editor, s.projectDir, storedDocumentPath('start.md'));
  await expect(editorBody(editor)).toContainText('Start', { timeout: 25_000 });
  return { editor, opened };
}

type PopOutAnswer = Awaited<ReturnType<OkDesktopBridge['noteWindow']['open']>>;

const START_PATH = storedDocumentPath('start.md');
const SECOND_PATH = storedDocumentPath('second.md');

function popOut(page: Page, path: DocumentPath): Promise<PopOutAnswer> {
  return page.evaluate(async (at) => {
    const bridge = window.okDesktop;
    if (bridge === undefined) throw new Error('This page has no desktop bridge');
    return bridge.noteWindow.open(at, 'tab-menu');
  }, path);
}

async function popOutAsNewWindow(app: ElectronApplication, page: Page): Promise<Page> {
  await expect
    .poll(() => popOut(page, START_PATH), {
      timeout: 15_000,
      message: 'main never took the pop-out as coming from a window that shows a brain',
    })
    .toEqual({ ok: true, outcome: 'created' });
  return waitForWindowByMode(app, 'note');
}

async function windowCountByKind(
  app: ElectronApplication,
  kind: OkDesktopWindowKind,
): Promise<number> {
  let count = 0;
  for (const p of app.windows()) {
    const shown = await p.evaluate(() => window.okDesktop?.windowKind).catch(() => undefined);
    if (shown === kind) count += 1;
  }
  return count;
}

async function webContentsIdFor(app: ElectronApplication, page: Page): Promise<number> {
  const win = await app.browserWindow(page);
  return win.evaluate((w: Electron.BrowserWindow) => w.webContents.id);
}

function editorBody(page: Page) {
  return page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)').first();
}

async function expectNoteOfBrain(note: Page, brainId: DeviceBrainId): Promise<void> {
  await expect
    .poll(() => localBrainShownAt(note.url()), {
      timeout: 20_000,
      message: 'the note window never reached an address of its brain',
    })
    .toBe(brainId);
  await expect(editorBody(note)).toContainText('Start', { timeout: 20_000 });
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

test.describe('Pop-out note windows on live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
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

  test('Open in New Window shows the document in a note window of its brain, full-window with reduced chrome', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('open');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor, opened } = await showBrain(app, s);
    await expect(editor.getByTestId('header-pane-button-agents')).toBeVisible();

    await clickAppMenuItem(app, editor, { label: 'Open in New Window', accelerator: null });
    const note = await waitForWindowByMode(app, 'note');
    await expectNoteOfBrain(note, opened.brainId);

    await expect(note.locator('[data-sidebar="trigger"]')).toHaveCount(0);
    await expect(note.locator('[data-editor-tab-scroll]')).toHaveCount(0);
    await expect(note.locator('[data-doc-panel-toggle]')).toHaveCount(0);
    await expect(note.getByRole('button', { name: 'Resources' })).toHaveCount(0);
    await expect(note.locator('[data-testid^="header-pane-"]')).toHaveCount(0);
    await expect(note.getByRole('group', { name: 'Panels', exact: true })).toHaveCount(0);
    await expect(note.locator('[data-note-window-mode-toggle]')).toBeVisible();

    const noteWindow = await app.browserWindow(note);
    const titlebar = await note.evaluate(() => {
      const header = document.querySelector('header');
      const current = document.querySelector('[data-slot="breadcrumb-page"][aria-current="page"]');
      const modeToggle = document.querySelector('[data-note-window-mode-toggle]');
      if (!(header instanceof HTMLElement)) throw new Error('note titlebar missing');
      if (!(current instanceof HTMLElement)) throw new Error('current breadcrumb missing');
      if (!(modeToggle instanceof HTMLElement)) throw new Error('mode toggle missing');
      const headerRect = header.getBoundingClientRect();
      const currentRect = current.getBoundingClientRect();
      const toggleRect = modeToggle.getBoundingClientRect();
      return {
        headerHeight: headerRect.height,
        headerCenterY: headerRect.top + headerRect.height / 2,
        breadcrumb: current.textContent,
        breadcrumbCenterY: currentRect.top + currentRect.height / 2,
        toggleCenterY: toggleRect.top + toggleRect.height / 2,
      };
    });
    expect(titlebar.headerHeight).toBe(48);
    expect(titlebar.breadcrumb).toBe('start');
    expect(Math.abs(titlebar.breadcrumbCenterY - titlebar.headerCenterY)).toBeLessThan(1);
    expect(Math.abs(titlebar.toggleCenterY - titlebar.headerCenterY)).toBeLessThan(1);

    expect(await noteWindow.evaluate((w: Electron.BrowserWindow) => w.getTitle())).toContain(
      'start',
    );
  });

  test('conversation and comments actions from a note window reach the main window showing its brain', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('handoff');
    track(s.tmpHome, s.projectDir);
    const agentDefinitionsDir = join(smokeUserHomeDir(s.tmpHome, TARGET), 'agents');
    seedAttachmentAgent(agentDefinitionsDir, s.tmpHome);
    const app = await launchApp(s, {
      OK_TEST_ACP_AGENTS_FILE: join(agentDefinitionsDir, 'acp-agents.json'),
    });
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);
    await registerAttachmentAgent(editor);

    const note = await popOutAsNewWindow(app, editor);

    await editor.evaluate(() => {
      const probe = window as unknown as { __noteWindowActiveInput?: unknown };
      window.addEventListener(
        'openknowledge:active-terminal-input',
        (event) => {
          probe.__noteWindowActiveInput = (event as CustomEvent).detail;
        },
        { once: true },
      );
    });
    expect(
      await note.evaluate(() =>
        window.okDesktop?.noteWindow.dispatchToMain({
          kind: 'active-input',
          text: 'Review this passage',
          newTab: true,
          submit: true,
          target: 'agents',
        }),
      ),
    ).toEqual({ ok: true });
    await expect
      .poll(
        () =>
          editor.evaluate(
            () =>
              (window as unknown as { __noteWindowActiveInput?: unknown }).__noteWindowActiveInput,
          ),
        { timeout: 15_000 },
      )
      .toEqual({
        text: 'Review this passage',
        newTab: true,
        submit: true,
        target: 'agents',
      });
    await editor
      .getByTestId('agent-thread-transcript')
      .filter({ visible: true })
      .getByTestId('agent-thread-agent-message')
      .getByText('attachment-received', { exact: true })
      .waitFor({ state: 'visible', timeout: 0 });

    expect(
      await note.evaluate(
        (documentPath) =>
          window.okDesktop?.noteWindow.dispatchToMain({
            kind: 'reveal-comments',
            documentPath,
            scope: 'doc',
          }),
        SECOND_PATH,
      ),
    ).toEqual({ ok: true });
    await expect(editorBody(editor)).toContainText('Second', { timeout: 15_000 });
    await expect(editor.locator('[role="tabpanel"]#panel-comments')).toBeVisible({
      timeout: 15_000,
    });
  });

  test('edits cross both live editor UIs in one app instance', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('sync');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);

    const note = await popOutAsNewWindow(app, editor);
    await expect(editorBody(note)).toBeVisible({ timeout: 15_000 });

    const fromPopOut = `pop-out-${Date.now()}`;
    await editorBody(note).click();
    await note.keyboard.type(fromPopOut);
    await expect(editorBody(editor)).toContainText(fromPopOut, { timeout: 15_000 });

    const fromMain = `main-${Date.now()}`;
    await editorBody(editor).click();
    await editor.keyboard.type(fromMain);
    await expect(editorBody(note)).toContainText(fromMain, { timeout: 15_000 });
  });

  test('re-popping the same document focuses the existing window', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('dedup');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);

    await popOutAsNewWindow(app, editor);
    expect(await popOut(editor, START_PATH)).toEqual({ ok: true, outcome: 'focused' });

    await expect.poll(() => windowCountByKind(app, 'note'), { timeout: 15_000 }).toBe(1);
  });

  test('New Terminal Window from a focused note window runs in its brain’s folder', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('menu');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);

    const note = await popOutAsNewWindow(app, editor);

    await clickAppMenuItem(app, note, { label: 'New Terminal Window', accelerator: null });

    const term = await waitForWindowByMode(app, 'terminal', { liveness: 'none' });
    await waitForShellReady(
      () => readTerminalText(term),
      (command) => typeInTerminal(term, `${command}\r`),
    );
    await typeInTerminal(term, `${SHELL_COMMANDS.workingDirectory('NOTE_TERMINAL_CWD')}\r`);
    await expect(async () => {
      const text = await readTerminalText(term);
      expect(reportedWorkingDirectory('NOTE_TERMINAL_CWD', text), text).toEqual(
        expect.stringContaining(basename(s.projectDir)),
      );
    }).toPass({ timeout: 15_000 });
  });

  test('closing the last window showing a brain closes its note windows, leaving no orphan', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('cascade');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const { editor } = await showBrain(app, s);

    await popOutAsNewWindow(app, editor);
    expect(await windowCountByKind(app, 'main')).toBe(1);

    const editorId = await webContentsIdFor(app, editor);
    await app.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.getAllWindows()
        .find((candidate) => candidate.webContents.id === id)
        ?.close();
    }, editorId);

    await expect.poll(() => windowCountByKind(app, 'note'), { timeout: 15_000 }).toBe(0);
  });

  test('a note window returns with its brain after quit and relaunch, on its document', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const s = seed('restore');
    track(s.tmpHome, s.projectDir);

    const first = await launchApp(s);
    captureStderrFor(first, { home: s.tmpHome, cleanupDirs: [] });
    const { editor, opened } = await showBrain(first, s);
    await expectNoteOfBrain(await popOutAsNewWindow(first, editor), opened.brainId);
    await closeAppForRelaunch(first);

    const second = await launchApp(s);
    registerAppCleanup(captureStderrFor, second, s);

    const restoredMain = await waitForWindowByMode(second, 'main');
    expect(await waitForLocalBrainRoute(restoredMain)).toBe(opened.brainId);
    const restored = await waitForWindowByMode(second, 'note');
    await expectNoteOfBrain(restored, opened.brainId);
  });
});

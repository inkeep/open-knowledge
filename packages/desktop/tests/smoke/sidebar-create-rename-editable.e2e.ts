import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_DEVICE_BRAIN_SETTINGS_PATH } from '@inkeep/openknowledge-core/local-api';
import { brainKey } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, JSHandle, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { parseDocument } from 'yaml';
import { clickAppMenuItem } from './_helpers/app-menu.ts';
import {
  localBrainShownAt,
  openFolderInWindow,
  openNewMainWindow,
  showLocalBrain,
} from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { personalSettingsPath } from './_helpers/personal-settings.test-helper';
import { homeEnv, SMOKE_ENABLED } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';
import { routeShape } from './_helpers/window-evidence';

const TARGET = resolveDesktopTarget();

interface SeededBrain {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function userDataDirFor(home: string): string {
  return join(home, 'electron-userdata');
}

function seedBrain(prefix: string): SeededBrain {
  const tmpHome = mkdtempSync(join(tmpdir(), `ok-sidebar-create-${prefix}-home-`));
  const brainDir = mkdtempSync(join(tmpdir(), `ok-sidebar-create-${prefix}-project-`));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  return { tmpHome, userDataDir: userDataDirFor(tmpHome), projectDir: brainDir };
}

async function launchApp(seed: SeededBrain): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${seed.userDataDir}`],
      timeout: 30_000,
      env: {
        ...homeEnv(seed.tmpHome),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        NODE_ENV: 'production',
        ...pickedFoldersEnv(seed.projectDir),
      },
    }),
  );
}

async function openStartDocument(app: ElectronApplication, seed: SeededBrain): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, seed.projectDir, storedDocumentPath('start.md'));
  return page;
}

async function createSidebarFileAndType(
  page: Page,
  seed: SeededBrain,
  documentPath: string,
  bodyText: string,
): Promise<void> {
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  const renameInput = page.getByRole('textbox', { name: /rename Untitled\.md/i });
  await renameInput.fill(documentPath);
  await renameInput.press('Enter');

  await expect(
    page.getByRole('treeitem', { name: new RegExp(`${documentPath}\\.md`) }),
  ).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(() => page.evaluate(() => window.location.hash), {
      timeout: 30_000,
      message: `${documentPath} did not become active`,
    })
    .toBe(`#/${documentPath}.md`);

  const editor = page
    .locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)')
    .first();
  await expect(editor).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const active = document.activeElement;
          return (
            active instanceof HTMLElement &&
            active.classList.contains('ProseMirror') &&
            !active.classList.contains('composer-prosemirror')
          );
        }),
      { timeout: 5_000, message: `${documentPath} editor did not receive focus after rename` },
    )
    .toBe(true);

  await page.keyboard.type(bodyText);
  await expect(editor).toContainText(bodyText, { timeout: 5_000 });
  await expect
    .poll(
      () => {
        const diskPath = join(seed.projectDir, `${documentPath}.md`);
        return existsSync(diskPath) ? readFileSync(diskPath, 'utf8') : '';
      },
      { timeout: 10_000, message: `${documentPath} typed text was not persisted` },
    )
    .toContain(bodyText);
}

test.describe('Sidebar create and rename editability smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('successive sidebar-created files remain editable after inline rename commit', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seed = seedBrain('editable');
    const app = await launchApp(seed);
    captureStderrFor(app, { home: seed.tmpHome, cleanupDirs: [seed.tmpHome, seed.projectDir] });

    const page = await openStartDocument(app, seed);
    await expect(
      page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)').first(),
    ).toBeVisible({
      timeout: 30_000,
    });

    await createSidebarFileAndType(page, seed, 'dd', 'first sidebar-created file is editable');
    await createSidebarFileAndType(page, seed, 'ddd', 'second sidebar-created file is editable');
  });

  for (const kind of ['file', 'folder']) {
    test(`File menu New ${kind} keeps the typed name focused through a folder update`, async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const seed = seedBrain(`menu-${kind}`);
      const app = await launchApp(seed);
      captureStderrFor(app, { home: seed.tmpHome, cleanupDirs: [seed.tmpHome, seed.projectDir] });
      const page = await openStartDocument(app, seed);
      await expect(page.getByRole('treeitem', { name: 'start.md', exact: true })).toBeVisible();
      await clickAppMenuItem(app, page, {
        label: kind === 'file' ? 'New file' : 'New folder',
        accelerator: null,
      });
      const input = page.getByRole('textbox', {
        name: kind === 'file' ? /rename Untitled\.md/i : /rename New Folder/i,
      });
      await expect(input).toBeVisible();
      await expect(input).toBeFocused();
      await page.keyboard.type('menu-name');
      await expect(input).toHaveValue(kind === 'file' ? 'menu-name.md' : 'menu-name');

      mkdirSync(join(seed.projectDir, 'aaa-arrival'));
      writeFileSync(join(seed.projectDir, 'aaa-arrival', 'child.md'), '# Arrived\n');
      await expect(page.getByRole('treeitem', { name: 'aaa-arrival', exact: true })).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(kind === 'file' ? 'menu-name.md' : 'menu-name');
      await page.keyboard.type('-kept');
      await expect(input).toHaveValue(kind === 'file' ? 'menu-name-kept.md' : 'menu-name-kept');
      await page.keyboard.press('Enter');
      await expect(input).toHaveCount(0);
      await expect(
        page.getByRole('treeitem', {
          name: kind === 'file' ? 'menu-name-kept.md' : 'menu-name-kept',
          exact: true,
        }),
      ).toBeVisible();
      await expect
        .poll(() =>
          existsSync(
            join(seed.projectDir, kind === 'file' ? 'menu-name-kept.md' : 'menu-name-kept'),
          ),
        )
        .toBe(true);
    });
  }
});

const BRAIN_EDITOR = '.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)';
const RESTART_RECOVERY_PANEL = '[data-slot="server-restart-recovery"]';
const REPORT_RESTART_RECOVERY_PANEL = 'okSmokeReportRestartRecoveryPanel';

interface RestartRecoveryRecord {
  panelInsertions: number;
}

interface RestartRecovery {
  inPage: JSHandle<RestartRecoveryRecord>;
  reported: RestartRecoveryRecord;
}

async function recordRestartRecovery(page: Page): Promise<RestartRecovery> {
  const reported: RestartRecoveryRecord = { panelInsertions: 0 };
  await page.exposeBinding(REPORT_RESTART_RECOVERY_PANEL, (_source, panelInsertions: number) => {
    reported.panelInsertions = panelInsertions;
  });
  const inPage = await page.evaluateHandle(
    ({ panel, binding }) => {
      const report: unknown = Reflect.get(window, binding);
      if (typeof report !== 'function') throw new Error(`${binding} is not exposed in this window`);
      const record: RestartRecoveryRecord = { panelInsertions: 0 };
      new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          mutation.addedNodes.forEach((node) => {
            if (node instanceof Element && (node.matches(panel) || node.querySelector(panel))) {
              record.panelInsertions += 1;
              void report(record.panelInsertions);
            }
          });
        }
      }).observe(document, { childList: true, subtree: true });
      return record;
    },
    { panel: RESTART_RECOVERY_PANEL, binding: REPORT_RESTART_RECOVERY_PANEL },
  );
  return { inPage, reported };
}

function restartRecoveryProgress(recovery: JSHandle<RestartRecoveryRecord>) {
  return recovery.evaluate(
    (record, selectors) => ({
      recoveryShown: record.panelInsertions > 0,
      panelNow: document.querySelector(selectors.panel)?.getAttribute('role') ?? null,
      editorNow: document.querySelector(selectors.editor) !== null,
    }),
    { panel: RESTART_RECOVERY_PANEL, editor: BRAIN_EDITOR },
  );
}

const FOLLOWED_RESTARTED_SERVER = {
  movedToNewSocket: true,
  recoveryShown: true,
  panelNow: null,
  editorNow: true,
};

interface DocumentSocket {
  readonly route: string;
  closed: boolean;
}

function recordDocumentSockets(page: Page): DocumentSocket[] {
  const sockets: DocumentSocket[] = [];
  page.on('websocket', (socket) => {
    const route = routeShape(socket.url());
    if (route === null || !route.endsWith('/collab')) return;
    const entry: DocumentSocket = { route, closed: false };
    sockets.push(entry);
    socket.on('close', () => {
      entry.closed = true;
    });
  });
  return sockets;
}

function movedToOneNewSocket(sockets: readonly DocumentSocket[], openedBefore: number): boolean {
  return (
    sockets.slice(0, openedBefore).every((socket) => socket.closed) &&
    sockets.slice(openedBefore).filter((socket) => !socket.closed).length === 1
  );
}

function markerCount(path: string, marker: string): number {
  return existsSync(path) ? readFileSync(path, 'utf8').split(marker).length - 1 : 0;
}

test.describe('Files tree choices in a brain window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('the View menu restores its hidden-files check after an enabled change is refused', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seed = seedBrain('hidden-refused');
    const app = await launchApp(seed);
    captureStderrFor(app, { home: seed.tmpHome, cleanupDirs: [seed.tmpHome, seed.projectDir] });
    const page = await waitForWindowByMode(app, 'main');
    const { brainId } = await openFolderInWindow(
      page,
      seed.projectDir,
      storedDocumentPath('start.md'),
    );
    const key = brainKey({ host: 'device', brainId });
    const path = personalSettingsPath(seed.tmpHome);
    const endpoint = LOCAL_DEVICE_BRAIN_SETTINGS_PATH.replace(
      '{brainKey}',
      encodeURIComponent(key),
    );
    const checked = () =>
      app.evaluate(
        ({ Menu }) =>
          Menu.getApplicationMenu()
            ?.items.find((item) => item.label === 'View')
            ?.submenu?.items.find((item) => item.label === 'Show hidden files')?.checked,
      );
    await expect.poll(checked).toBe(false);
    let checkedAtWrite: boolean | undefined;
    await page.route(
      (url) => url.pathname === endpoint,
      async (route) => {
        if (route.request().method() === 'PATCH') {
          checkedAtWrite = await checked();
          const document = parseDocument(existsSync(path) ? readFileSync(path, 'utf8') : '{}');
          document.setIn(['brains', key, 'files'], 'blocked');
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, document.toString());
        }
        await route.continue();
      },
    );
    const [response] = await Promise.all([
      page.waitForResponse(
        (reply) =>
          new URL(reply.url()).pathname === endpoint && reply.request().method() === 'PATCH',
      ),
      clickAppMenuItem(app, page, { label: 'Show hidden files', accelerator: null }),
    ]);
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE' });
    expect(checkedAtWrite).toBe(true);
    await expect(page.getByText('Not saved', { exact: true })).toBeVisible();
    await expect.poll(checked).toBe(false);
  });
});

test.describe('A brain’s windows across Restart Server', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a hidden-files choice is saved for the brain and reaches its other open window', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seed = seedBrain('hidden-windows');
    writeFileSync(join(seed.projectDir, '.outline.md'), '# Outline\n');
    const app = await launchApp(seed);
    captureStderrFor(app, { home: seed.tmpHome, cleanupDirs: [seed.tmpHome, seed.projectDir] });
    const page = await waitForWindowByMode(app, 'main');
    const { brainId } = await openFolderInWindow(
      page,
      seed.projectDir,
      storedDocumentPath('start.md'),
    );
    const other = await openNewMainWindow(app, page);
    await showLocalBrain(other, brainId, storedDocumentPath('start.md'));
    await expect(other.getByRole('treeitem', { name: 'start.md', exact: true })).toBeVisible();
    await other.getByRole('button', { name: 'Tree view options' }).click();
    const peerChoice = other.getByTestId('tree-options-show-hidden-files');
    await expect(peerChoice).toBeEnabled();
    await expect(peerChoice).toHaveAttribute('aria-checked', 'false');
    await peerChoice.press('Escape');

    await page.getByRole('button', { name: 'Tree view options' }).click();
    await page.getByTestId('tree-options-show-hidden-files').click();
    const path = personalSettingsPath(seed.tmpHome);
    await expect
      .poll(() =>
        existsSync(path)
          ? parseDocument(readFileSync(path, 'utf8')).getIn([
              'brains',
              `local/${brainId}`,
              'files',
              'showHidden',
            ])
          : undefined,
      )
      .toBe(true);
    await expect(other.getByRole('treeitem', { name: '.outline.md', exact: true })).toBeVisible();
  });

  test('both windows on a brain follow its server through Restart Server, and a marker typed after it reaches the file once', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seed = seedBrain('restart');
    const app = await launchApp(seed);
    captureStderrFor(app, { home: seed.tmpHome, cleanupDirs: [seed.tmpHome, seed.projectDir] });

    const page = await waitForWindowByMode(app, 'main');
    const sockets = recordDocumentSockets(page);
    const { brainId } = await openFolderInWindow(
      page,
      seed.projectDir,
      storedDocumentPath('start.md'),
    );
    const editor = page.locator(BRAIN_EDITOR).first();
    await expect(editor).toContainText('Seed document.', { timeout: 30_000 });

    let otherSockets: DocumentSocket[] = [];
    const observedWindow = app.waitForEvent('window', {
      timeout: 20_000,
      predicate(opened) {
        otherSockets = recordDocumentSockets(opened);
        return true;
      },
    });
    const [other, recordedWindow] = await Promise.all([
      openNewMainWindow(app, page),
      observedWindow,
    ]);
    expect(recordedWindow).toBe(other);
    await showLocalBrain(other, brainId, storedDocumentPath('start.md'));
    const otherEditor = other.locator(BRAIN_EDITOR).first();
    await expect(otherEditor).toContainText('Seed document.', { timeout: 30_000 });
    await expect.poll(() => movedToOneNewSocket(sockets, 0), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => movedToOneNewSocket(otherSockets, 0), { timeout: 30_000 }).toBe(true);
    const openedBefore = { page: sockets.length, other: otherSockets.length };
    const recoveries = {
      page: await recordRestartRecovery(page),
      other: await recordRestartRecovery(other),
    };

    try {
      expect(await page.evaluate(() => window.okDesktop?.restartServer())).toMatchObject({
        ok: true,
      });

      await expect
        .poll(
          async () => ({
            movedToNewSocket: movedToOneNewSocket(sockets, openedBefore.page),
            ...(await restartRecoveryProgress(recoveries.page.inPage)),
          }),
          {
            timeout: 60_000,
            message:
              'the window never moved its document connection to the restarted server and reopened its document',
          },
        )
        .toEqual(FOLLOWED_RESTARTED_SERVER);
      await expect
        .poll(
          async () => ({
            movedToNewSocket: movedToOneNewSocket(otherSockets, openedBefore.other),
            ...(await restartRecoveryProgress(recoveries.other.inPage)),
          }),
          {
            timeout: 60_000,
            message:
              'the second window never moved its document connection to the restarted server and reopened its document',
          },
        )
        .toEqual(FOLLOWED_RESTARTED_SERVER);
      expect(localBrainShownAt(page.url())).toBe(brainId);
      expect(localBrainShownAt(other.url())).toBe(brainId);

      const marker = `typed-after-restart-${test.info().testId}`;
      await editor.getByText('Seed document.').click();
      await page.keyboard.press('End');
      await page.keyboard.type(` ${marker}`);
      await expect(editor).toContainText(marker, { timeout: 5_000 });
      await expect(otherEditor).toContainText(marker, { timeout: 30_000 });
      await expect
        .poll(() => markerCount(join(seed.projectDir, 'start.md'), marker), {
          timeout: 30_000,
          message: 'the marker typed after the restart did not reach the file exactly once',
        })
        .toBe(1);
    } finally {
      await test.info().attach('restart-document-sockets', {
        body: JSON.stringify(
          {
            firstWindow: sockets,
            secondWindow: otherSockets,
            openedBefore,
            recoveryPanelInsertions: {
              firstWindow: recoveries.page.reported.panelInsertions,
              secondWindow: recoveries.other.reported.panelInsertions,
            },
          },
          null,
          2,
        ),
        contentType: 'application/json',
      });
    }
  });
});

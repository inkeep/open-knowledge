import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storageName } from '@inkeep/openknowledge-core/names';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core/schemas/cc1';
import type { Page, Request } from '@playwright/test';
import { localBrainAddress, openBrainOfFolder, showLocalBrain } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  homeEnv,
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const FILES_PATH = /^\/v1\/brains\/[^/]+\/files$/;
const DirectoryPageSchema = FilePageSchema.extend({
  folderRevision: FilePageSchema.shape.folderRevision.unwrap(),
});

interface DirectoryRead {
  readonly parentPath: string;
  readonly cursor: string | null;
  readonly requestSequence: number;
  readonly result: ReturnType<typeof captureDirectoryPage>;
  outcome?: 'completed' | Error;
  finishedSequence?: number;
}

async function captureDirectoryPage(request: Request, parentPath: string, cursor: string | null) {
  let status: number | undefined;
  try {
    const response = await request.response();
    if (response === null) throw new Error(request.failure()?.errorText ?? 'No HTTP response');
    status = response.status();
    if (!response.ok()) throw new Error(response.statusText() || 'Unsuccessful response');
    return DirectoryPageSchema.parse(await response.json());
  } catch (cause) {
    const statusDetail = status === undefined ? '' : ` (HTTP ${status})`;
    const message = cause instanceof Error ? cause.message : String(cause);
    return new Error(
      `Files read for folderPath=${JSON.stringify(parentPath)} cursor=${JSON.stringify(cursor)}${statusDetail} failed: ${message}`,
      { cause },
    );
  }
}

async function requireDirectoryPage(read: DirectoryRead) {
  const result = await read.result;
  if (result instanceof Error) throw result;
  return result;
}

async function folderHasChildren(reads: readonly DirectoryRead[], folder: string) {
  const root = reads.findLast(({ parentPath, cursor }) => parentPath === '' && cursor === null);
  if (root === undefined) return undefined;
  const { items } = await requireDirectoryPage(root);
  for (const item of items) {
    if (item.kind === 'folder' && item.path === folder) return item.hasChildren;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function row(page: Page, name: string) {
  return page.getByRole('treeitem', { name: new RegExp(`^${escapeRegExp(name)}/?(?:\\s|$)`) });
}

async function expand(page: Page, name: string): Promise<void> {
  const folder = row(page, name);
  await expect(folder).toHaveAttribute('aria-expanded', 'false');
  await folder.focus();
  await folder.press('ArrowRight');
  await expect(folder).toHaveAttribute('aria-expanded', 'true');
}

async function holdStartupList(page: Page) {
  const { promise, resolve } = Promise.withResolvers<void>();
  let requested = false;
  const startupList = (url: URL) =>
    url.protocol === 'http:' && url.hostname === '127.0.0.1' && FILES_PATH.test(url.pathname);
  await page.route(startupList, async (route, request) => {
    const query = new URL(request.url()).searchParams;
    if (
      request.method() === 'GET' &&
      query.get('recursive') === 'true' &&
      !query.has('folderPath') &&
      !query.has('folderId') &&
      !query.has('cursor')
    ) {
      requested = true;
      await promise;
    }
    await route.continue();
  });
  return {
    requested: () => requested,
    release: resolve,
    async dispose() {
      resolve();
      await page.unrouteAll({ behavior: 'wait' });
    },
  };
}

test('the desktop sidebar reads each folder once per directory revision, not again on re-expand, and lists disk-only files', async ({
  captureStderrFor,
}) => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.setTimeout(sumOfDeclaredBoundsMs(test.info()));

  const stamp = randomUUID().slice(0, 8);
  const userDataDir = mkdtempSync(join(tmpdir(), 'ok-pw-userdata-namespace-'));
  const tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-sidebar-namespace-home-')));
  const contentDir = join(tmpHome, 'content');
  const folders = [`alpha-${stamp}`, `beta-${stamp}`, `gamma-${stamp}`];
  const diskOnly = `pictures-${stamp}`;
  const recoveryFolder = `new-pictures-${stamp}`;
  const savedDoc = `saved-${stamp}`;
  const startDocName = `start-${stamp}`;
  const startDoc = storedDocumentPath(`${startDocName}.md`);
  const startupPhoto = storedDocumentPath(`startup-photo-${stamp}.png`);
  mkdirSync(join(contentDir, '.openknowledge'), { recursive: true });
  writeFileSync(join(contentDir, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(contentDir, `${savedDoc}.md`), '# Saved tab\n');
  writeFileSync(join(contentDir, startDoc), '# Start\n');
  writeFileSync(
    join(contentDir, startupPhoto),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  for (const folder of folders) {
    mkdirSync(join(contentDir, folder), { recursive: true });
    writeFileSync(join(contentDir, folder, `leaf-${folder}.md`), `# ${folder}\n`);
  }
  mkdirSync(join(contentDir, diskOnly), { recursive: true });
  writeFileSync(join(contentDir, diskOnly, 'photo.png'), 'not a real png');
  mkdirSync(join(contentDir, recoveryFolder), { recursive: true });

  const app = await launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDir}`],
      localHostSandbox: true,
      env: {
        ...homeEnv(tmpHome),
        NODE_ENV: 'production',
        OK_TEST_ENABLE_ROUTES: '1',
        ...pickedFoldersEnv(contentDir),
      },
      timeout: 30_000,
    }),
  );
  captureStderrFor(app, { home: tmpHome, cleanupDirs: [userDataDir, tmpHome] });
  const context = app.context();
  const paths = new Map<string, string>();
  const reads: DirectoryRead[] = [];
  const readsByRequest = new WeakMap<Request, DirectoryRead>();
  let listingEventSequence = 0;
  context.on('request', (request) => {
    if (request.method() !== 'GET') return;
    const url = new URL(request.url());
    const query = url.searchParams;
    if (!FILES_PATH.test(url.pathname) || query.get('recursive') === 'true') return;
    const id = query.get('folderId');
    const parentPath = () =>
      id === null ? (query.get('folderPath') ?? '') : (paths.get(id) ?? id);
    const cursor = query.get('cursor');
    if (parentPath() === '' && cursor === null && query.get('limit') === '1') return;
    const read: DirectoryRead = {
      get parentPath() {
        return parentPath();
      },
      cursor,
      requestSequence: ++listingEventSequence,
      result: captureDirectoryPage(request, parentPath(), cursor).then((result) => {
        if (!(result instanceof Error)) {
          for (const item of result.items) {
            if (item.kind === 'folder') paths.set(item.id, item.path);
          }
        }
        read.outcome = result instanceof Error ? result : 'completed';
        return result;
      }),
    };
    reads.push(read);
    readsByRequest.set(request, read);
  });
  context.on('requestfinished', (request) => {
    const read = readsByRequest.get(request);
    if (read !== undefined) read.finishedSequence = ++listingEventSequence;
  });
  const editor = await waitForWindowByMode(app, 'main');
  await editor.addInitScript(
    (allChannels) => {
      window.addEventListener('openknowledge:documents-changed', (event) => {
        if (!(event instanceof CustomEvent)) return;
        const detail = event.detail as { channels?: unknown; dirs?: unknown } | null;
        const channels = detail?.channels;
        if (
          detail?.dirs === undefined &&
          Array.isArray(channels) &&
          allChannels.every((channel) => channels.includes(channel))
        ) {
          document.documentElement.dataset.sidebarSignalsReady = 'true';
        }
      });
    },
    [...DerivedViewChannelSchema.options],
  );
  const { brainId, origin } = await openBrainOfFolder(editor, contentDir);
  const sessionKey = storageName('editor-tabs-v3', {
    per: 'brain',
    brain: { host: 'device', brainId },
  });
  if (sessionKey === undefined) throw new Error('The test brain has no editor tab session key');
  await editor.addInitScript(
    ({ key, address, tabId }) => {
      if (location.href !== address) return;
      localStorage.setItem(
        key,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          focusedPaneId: 'pane-main',
          panes: [
            { id: 'pane-main', openTabs: [tabId], pinnedTabIds: [], activeTabId: tabId, size: 100 },
          ],
        }),
      );
    },
    { key: sessionKey, address: localBrainAddress(brainId, startDoc), tabId: savedDoc },
  );

  const docStartupList = await holdStartupList(editor);

  const [first] = folders as [string, string, string];
  const firstRow = row(editor, first);
  const start = row(editor, startDoc);
  const selectedRows = editor.getByRole('treeitem', { selected: true });
  const readSelectedPaths = () =>
    selectedRows.evaluateAll((items) =>
      items.map((item) => item.getAttribute('data-item-path')).sort(),
    );
  try {
    await showLocalBrain(editor, brainId, startDoc);
    for (const folder of [...folders, diskOnly, recoveryFolder])
      await expect(row(editor, folder)).toBeVisible({ timeout: 60_000 });

    await expect.poll(docStartupList.requested).toBe(true);
    await expect(editor.locator(`[data-editor-tab-id="${savedDoc}"]`)).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(row(editor, `${savedDoc}.md`)).toHaveAttribute('aria-selected', 'true');
    await firstRow.press('ControlOrMeta+Space');
    await expect.poll(readSelectedPaths).toEqual([`${first}/`, `${savedDoc}.md`]);
    await expect(firstRow).toHaveAttribute('aria-expanded', 'false');
    await firstRow.focus();
    await expect(firstRow).toBeFocused();
    await expect(start).toHaveAttribute('aria-selected', 'false');
    docStartupList.release();
    await expect(editor.locator(`[data-editor-tab-id="${startDocName}"]`)).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(
      editor.getByRole('heading', { level: 1, name: 'Start', exact: true }),
    ).toBeVisible();
    await editor.keyboard.press('ArrowRight');
    await expect(firstRow).toHaveAttribute('aria-expanded', 'true');
  } finally {
    await docStartupList.dispose();
  }

  for (const folder of folders) {
    if (folder !== first) await expand(editor, folder);
    await expect(row(editor, `leaf-${folder}.md`)).toBeVisible({ timeout: 15_000 });
    if (folder !== first) continue;
    await test.step('cancelling Trash preserves the selection for the next Delete', async () => {
      const dialog = editor.getByRole('alertdialog');
      const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
      await start.focus();
      await expect(start).toBeFocused();
      const selectedBeforeDelete = await readSelectedPaths();
      expect(selectedBeforeDelete).not.toHaveLength(0);

      await editor.keyboard.press('Delete');
      const firstTitle = await dialog.getByRole('heading').innerText();
      await cancel.click();
      await expect(dialog).toBeHidden();
      await expect(start).toBeFocused();
      expect(await readSelectedPaths()).toEqual(selectedBeforeDelete);

      await editor.keyboard.press('Delete');
      await expect(dialog).toBeVisible();
      try {
        await expect(dialog).toHaveAccessibleName(firstTitle);
      } finally {
        await cancel.click();
        await expect(dialog).toBeHidden();
      }
    });
  }
  await expand(editor, diskOnly);
  await expect(row(editor, 'photo.png')).toBeVisible({ timeout: 15_000 });

  await expect.poll(() => folderHasChildren(reads, recoveryFolder)).toBe(false);
  await expand(editor, recoveryFolder);
  expect(reads.some((read) => read.parentPath === recoveryFolder)).toBe(false);
  await expect(editor.locator('html')).toHaveAttribute('data-sidebar-signals-ready', 'true');

  const recoverySignal = await editor.evaluateHandle(() => {
    const changeEvent = 'openknowledge:documents-changed';
    const dispatchEvent = window.dispatchEvent;
    const observedScopes = new Set<string>();
    let reconciled = false;
    let forwarded = false;
    let pendingGeneral: CustomEvent | undefined;
    const forwardGeneral = () => {
      if (!reconciled || forwarded || pendingGeneral === undefined) return;
      const event = pendingGeneral;
      pendingGeneral = undefined;
      forwarded = true;
      dispatchEvent.call(window, event);
    };
    window.dispatchEvent = (event) => {
      if (event.type !== changeEvent || !(event instanceof CustomEvent)) {
        return dispatchEvent.call(window, event);
      }
      const detail = event.detail as {
        channels?: string[];
        dirs?: string[];
        reconnect?: true;
      } | null;
      if (!detail?.channels?.includes('files')) return dispatchEvent.call(window, event);
      if (detail.reconnect || detail.channels.length !== 1) {
        observedScopes.add('system sync');
      } else if (detail.dirs !== undefined) {
        observedScopes.add(JSON.stringify(detail.dirs));
      } else {
        observedScopes.add('general');
        if (!forwarded) pendingGeneral ??= event;
        forwardGeneral();
      }
      return true;
    };
    return {
      release() {
        reconciled = true;
        forwardGeneral();
      },
      status: () => ({ forwarded, observedScopes: [...observedScopes] }),
      restore() {
        window.dispatchEvent = dispatchEvent;
      },
    };
  });
  const sequenceBeforeRecoveryWrite = listingEventSequence;
  try {
    writeFileSync(join(contentDir, recoveryFolder, 'new-photo.png'), 'not a real png');
    const response = await editor.request.post(new URL('/api/test-rescan-files', origin).href);
    await expect(response).toBeOK();
    await recoverySignal.evaluate((signal) => signal.release());
    await expect
      .poll(() => recoverySignal.evaluate((signal) => signal.status()), {
        message: 'The settled rescan must deliver a general files notification',
      })
      .toMatchObject({ forwarded: true });
    await expect.poll(() => folderHasChildren(reads, recoveryFolder)).toBe(true);
    await expect(row(editor, 'new-photo.png'))
      .toBeVisible()
      .catch((visibilityError: unknown) => {
        const recoveryReads = reads.filter((read) => read.parentPath === recoveryFolder);
        const failed = recoveryReads.find((read) => read.outcome instanceof Error)?.outcome;
        if (failed instanceof Error) throw new Error(failed.message, { cause: visibilityError });
        const pending = recoveryReads.find((read) => read.outcome === undefined);
        const state = pending
          ? `pending (cursor=${JSON.stringify(pending.cursor)})`
          : recoveryReads.length === 0
            ? 'never issued'
            : 'completed';
        throw new Error(`Files GET for folderPath=${JSON.stringify(recoveryFolder)} was ${state}`, {
          cause: visibilityError,
        });
      });
  } finally {
    await recoverySignal.evaluate((signal) => signal.restore());
    await recoverySignal.dispose();
  }

  const listed = ['', ...folders, diskOnly, recoveryFolder];
  await Promise.all(reads.map((read) => read.result));
  const firstRecoveryRead = reads.find((read) => read.parentPath === recoveryFolder);
  if (firstRecoveryRead === undefined) {
    throw new Error(`No files GET was observed for ${recoveryFolder}`);
  }
  const settled = await Promise.all(
    reads.map(async (read) => {
      const page = await requireDirectoryPage(read);
      return {
        parentPath: read.parentPath,
        cursor: read.cursor,
        revision: page.folderRevision,
        items: page.items,
        finishedSequence: read.finishedSequence,
      };
    }),
  );
  const refreshedRootCompletions: number[] = [];
  for (const { parentPath, cursor, finishedSequence, items } of settled) {
    if (parentPath !== '' || cursor !== null || finishedSequence === undefined) continue;
    if (finishedSequence <= sequenceBeforeRecoveryWrite) continue;
    if (
      items.some(
        (item) => item.kind === 'folder' && item.path === recoveryFolder && item.hasChildren,
      )
    ) {
      refreshedRootCompletions.push(finishedSequence);
    }
  }
  expect(
    refreshedRootCompletions,
    `No completed first-page root files GET reported children for ${recoveryFolder} after the PNG write`,
  ).not.toHaveLength(0);
  expect(
    firstRecoveryRead.requestSequence,
    `The first files GET for ${recoveryFolder} must start after the root response reporting children completes`,
  ).toBeGreaterThan(Math.min(...refreshedRootCompletions));
  expect([...new Set(settled.map((read) => read.parentPath))].sort()).toEqual([...listed].sort());
  expect(settled.filter((read) => read.cursor !== null)).toEqual([]);
  for (const parentPath of listed) {
    const revisions = settled
      .filter((read) => read.parentPath === parentPath)
      .map((read) => read.revision);
    expect(
      new Set(revisions).size,
      `${parentPath || 'root'} was read again at an unchanged revision: ${revisions.join(', ')}`,
    ).toBe(revisions.length);
  }

  const readsBeforeReexpand = reads.length;
  await row(editor, first).press('ArrowLeft');
  await expand(editor, first);
  expect(reads).toHaveLength(readsBeforeReexpand);

  await test.step('rewriting a startup PNG address preserves folder keyboard focus', async () => {
    const assetStartupList = await holdStartupList(editor);
    try {
      await editor.evaluate(
        ({ address, key }) => {
          localStorage.removeItem(key);
          history.replaceState(null, '', address);
        },
        { address: localBrainAddress(brainId, startupPhoto), key: sessionKey },
      );
      await editor.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(assetStartupList.requested).toBe(true);
      await expect(firstRow).toHaveAttribute('aria-expanded', 'false');
      await expect(row(editor, startupPhoto)).toBeVisible();
      await firstRow.focus();
      await expect(firstRow).toBeFocused();

      assetStartupList.release();
      await expect.poll(() => new URL(editor.url()).hash).toBe(`#/__asset__/${startupPhoto}`);
      await expect(editor.getByRole('img', { name: startupPhoto, exact: true })).toBeVisible();
      await editor.keyboard.press('ArrowRight');
      await expect(firstRow).toHaveAttribute('aria-expanded', 'true');
      await expect(firstRow).toBeFocused();
    } finally {
      await assetStartupList.dispose();
    }
  });
});

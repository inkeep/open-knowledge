import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  deleteBrainPath,
  expect,
  routeBrainMutation,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';

const NEW_FILE_DIALOG = /New file/i;

function savingDot(page: Page) {
  return page.locator('[data-testid="sync-status-dot"][aria-label="Saving…"]');
}

function readIfPresent(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf-8') : null;
}

async function gotoSynced(page: Page, hash: string): Promise<void> {
  await page.goto(hash);
  await page.waitForLoadState('domcontentloaded');
  await waitForActiveProviderSynced(page);
}

async function keptCopiesOfUntitled(): Promise<string[]> {
  const names = (await indexedDB.databases()).flatMap(({ name }) =>
    name?.endsWith(':recovered-edits-v2') === true ? [name] : [],
  );
  const kept: string[] = [];
  for (const name of names) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (db.objectStoreNames.contains('edits')) {
      const rows = await new Promise<
        Array<{ docName: string; markdown: string; resume?: unknown }>
      >((resolve, reject) => {
        const request = db.transaction('edits').objectStore('edits').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const row of rows)
        if (row.docName === 'untitled.md' && row.resume !== undefined) kept.push(row.markdown);
    }
    db.close();
  }
  return kept;
}

async function pressNewItemShortcut(page: Page): Promise<void> {
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.waitForFunction(
    () => document.activeElement === null || document.activeElement === document.body,
    null,
    { timeout: 1_000 },
  );
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Alt+KeyN`);
}

test.describe('new-item shortcut fast path', () => {
  test.describe.configure({ mode: 'serial' });

  test('creates untitled docs without the dialog, numbering past the taken names', async ({
    page,
    workerServer,
  }) => {
    await deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md');
    await deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md');
    await gotoSynced(page, '/#/test-doc.md');

    await pressNewItemShortcut(page);
    await page.waitForFunction(() => window.location.hash === '#/untitled.md', null, {
      timeout: 10_000,
    });
    await expect(page.getByRole('dialog', { name: NEW_FILE_DIALOG })).toBeHidden();
    await expect(page.locator('.ProseMirror:focus')).toHaveCount(1, { timeout: 10_000 });
    await waitForActiveProviderSynced(page);

    await pressNewItemShortcut(page);
    await page.waitForFunction(() => window.location.hash === '#/untitled-2.md', null, {
      timeout: 10_000,
    });
    await expect(page.getByRole('dialog', { name: NEW_FILE_DIALOG })).toBeHidden();

    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('ControlOrMeta+KeyK');
    await page
      .getByRole('option', { name: /^New file/ })
      .first()
      .click();
    const dialog = page.getByRole('dialog', { name: NEW_FILE_DIALOG });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByLabel(/^File name$/i)).toBeVisible();
    await expect(dialog.getByText('Start from')).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await brainFileActions(workerServer.baseURL).locate('file', 'untitled-2.md')) !==
          undefined,
        { timeout: 10_000 },
      )
      .toBe(true);

    await deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md');
    await deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md');
  });

  test('opens the new page before its create answers and saves what was typed once it lands', async ({
    page,
    workerServer,
  }) => {
    await withCleanup(async () => {
      await gotoSynced(page, '/#/test-doc.md');
      const { promise: createHeld, resolve: holdCreate } = Promise.withResolvers<void>();
      const { promise: releaseCreate, resolve: letCreateThrough } = Promise.withResolvers<void>();
      await routeBrainMutation(
        page,
        'create-page',
        async (route) => {
          holdCreate();
          await releaseCreate;
          await route.continue();
        },
        { times: 1 },
      );

      await pressNewItemShortcut(page);
      await createHeld;
      await page.waitForFunction(() => window.location.hash === '#/untitled.md', null, {
        timeout: 10_000,
      });
      const editor = page.locator('.ProseMirror:focus');
      await expect(editor).toHaveCount(1);
      await page.keyboard.type('Typed before the create answered');
      await expect(editor).toHaveText('Typed before the create answered');
      expect(existsSync(join(workerServer.contentDir, 'untitled.md'))).toBe(false);

      letCreateThrough();

      await expect
        .poll(() => readIfPresent(join(workerServer.contentDir, 'untitled.md')), {
          timeout: 15_000,
        })
        .toBe('Typed before the create answered\n');
      await expect(savingDot(page)).toHaveCount(0, { timeout: 15_000 });
      expect(page.url()).toMatch(/#\/untitled\.md$/);
    }, [() => deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md')]);
  });

  test('a fast create whose name was taken moves the open page to the next free name', async ({
    page,
    api,
    workerServer,
  }) => {
    const taken = `shortcut-taken-${randomUUID()}`;
    await withCleanup(async () => {
      await api.createPage(`${taken}.md`);
      await gotoSynced(page, '/#/test-doc.md');

      let duplicateStatus: number | undefined;
      const { promise: typedFirst, resolve: answerTheCreate } = Promise.withResolvers<void>();
      await routeBrainMutation(
        page,
        'create-page',
        async (route) => {
          await typedFirst;
          const body = route.request().postDataJSON() as Record<string, unknown>;
          const response = await route.fetch({
            postData: JSON.stringify({ ...body, path: `${taken}.md` }),
          });
          duplicateStatus = response.status();
          await route.fulfill({ response });
        },
        { times: 1 },
      );

      await pressNewItemShortcut(page);
      const focused = page.locator('.ProseMirror:focus');
      await expect(focused).toHaveCount(1, { timeout: 10_000 });
      await page.keyboard.type('Kept under the free name');
      await expect(focused).toHaveText('Kept under the free name');
      expect(page.url()).toMatch(/#\/untitled\.md$/);

      answerTheCreate();
      await page.waitForFunction(() => window.location.hash === '#/untitled-2.md', null, {
        timeout: 10_000,
      });
      await expect(
        page.locator('[data-ok-activity-host="untitled-2.md"] .ProseMirror:focus'),
      ).toHaveText('Kept under the free name', { timeout: 10_000 });
      await page.keyboard.type(' and after');
      expect(duplicateStatus).toBe(409);
      await expect(page.getByRole('dialog', { name: NEW_FILE_DIALOG })).toBeHidden();
      await expect
        .poll(() => readIfPresent(join(workerServer.contentDir, 'untitled-2.md')), {
          timeout: 15_000,
        })
        .toBe('Kept under the free name and after\n');
      expect(readIfPresent(join(workerServer.contentDir, 'untitled.md'))).toBeNull();
    }, [
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md'),
      () => deleteBrainPath(workerServer.baseURL, 'file', `${taken}.md`),
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md'),
    ]);
  });

  test('a renderer that crashes after its create reached the server reopens the page with what was typed, and creates it once', async ({
    page,
    workerServer,
  }) => {
    await withCleanup(async () => {
      await gotoSynced(page, '/#/test-doc.md');
      const keys: string[] = [];
      const createsSent: string[] = [];
      const countCreates = (request: Request) => {
        if (request.method() !== 'POST' || !request.url().endsWith('/documents')) return;
        const body = request.postDataJSON() as Record<string, unknown>;
        if (body.path === 'untitled.md') createsSent.push(String(body.idempotencyKey));
      };
      page.on('request', countCreates);
      const { promise: createLanded, resolve: landCreate } = Promise.withResolvers<number>();
      await routeBrainMutation(
        page,
        'create-page',
        async (route) => {
          keys.push(
            String((route.request().postDataJSON() as Record<string, unknown>).idempotencyKey),
          );
          landCreate((await route.fetch()).status());
        },
        { times: 1 },
      );

      await pressNewItemShortcut(page);
      const editor = page.locator('.ProseMirror:focus');
      await expect(editor).toHaveCount(1, { timeout: 10_000 });
      await page.keyboard.type('Typed before the crash');
      await expect(editor).toHaveText('Typed before the crash');
      expect(await createLanded).toBe(201);
      await expect
        .poll(() => page.evaluate(keptCopiesOfUntitled), { timeout: 10_000 })
        .toEqual(['Typed before the crash\n']);

      const cdp = await page.context().newCDPSession(page);
      const crashed = page.waitForEvent('crash', { timeout: 10_000 });
      void cdp.send('Page.crash').catch(() => undefined);
      await crashed;
      const reopened = await page.context().newPage();
      reopened.on('request', countCreates);
      await routeBrainMutation(
        reopened,
        'create-page',
        async (route) => {
          keys.push(
            String((route.request().postDataJSON() as Record<string, unknown>).idempotencyKey),
          );
          await route.continue();
        },
        { times: 1 },
      );
      await reopened.goto('/#/untitled.md');

      await expect
        .poll(() => readIfPresent(join(workerServer.contentDir, 'untitled.md')), {
          timeout: 20_000,
        })
        .toBe('Typed before the crash\n');
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect(createsSent).toEqual([keys[0], keys[0]]);
      expect(readIfPresent(join(workerServer.contentDir, 'untitled-2.md'))).toBeNull();
      await expect(
        reopened.locator('[data-ok-activity-host="untitled.md"] .ProseMirror'),
      ).toHaveText('Typed before the crash', { timeout: 10_000 });
      await expect
        .poll(() => reopened.evaluate(keptCopiesOfUntitled), { timeout: 15_000 })
        .toEqual([]);
      await reopened.close();
    }, [
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md'),
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md'),
    ]);
  });
});

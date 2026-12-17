import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  documentContentUrl,
  expect,
  resetContentToFixtureBaseline,
  test,
  type WorkerServer,
} from './_helpers';

const BASE_FM_DOC = `---
title: Initial
status: draft
cluster: research
---

# Body

Some content here.
`;

const diskSeededFiles: string[] = [];

function propertyOrder(panel: Locator): Promise<string[]> {
  return panel
    .locator('[data-testid="property-row"]')
    .filter({ hasNot: panel.page().getByTestId('property-placeholder-name') })
    .evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.key ?? ''));
}

async function expandObjectAndClickAdd(scope: Locator, key: string): Promise<void> {
  await scope.getByRole('button', { name: `Expand ${key}`, exact: true }).click();

  const add = scope.getByRole('button', { name: `Add property to ${key}`, exact: true });
  await expect
    .poll(() =>
      add.evaluate((button) => {
        const panel = button.closest('[data-slot="collapsible-content"]');
        return panel !== null && panel.scrollHeight <= panel.clientHeight;
      }),
    )
    .toBe(true);

  await add.click();
}

function dragAnnouncement(panel: Locator): Locator {
  return panel.locator('[role="status"][aria-live="assertive"]');
}

function dragHandle(panel: Locator, key: string): Locator {
  return panel.getByRole('button', { name: `Drag ${key} to reorder` });
}

async function expectMovedOver(panel: Locator, targetKey: string): Promise<void> {
  const over = new RegExp(`over droppable area (\\S*::)?${targetKey}((::| )\\d+)?\\.$`);
  await expect(dragAnnouncement(panel).filter({ hasText: over })).toHaveCount(1);
}

function centerDragPath(handle: Locator, travel: number): Promise<{ x: number; y: number }> {
  return handle.evaluate((element, distance) => {
    let scroller = element.parentElement;
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
      )
    ) {
      scroller = scroller.parentElement;
    }
    if (scroller) {
      const view = scroller.getBoundingClientRect();
      const start = element.getBoundingClientRect();
      const midway = start.top + start.height / 2 + distance / 2;
      scroller.scrollBy({ top: midway - (view.top + view.height / 2), behavior: 'instant' });
    }
    const box = element.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }, travel);
}

async function dragWithMouse(panel: Locator, key: string, targetKey: string): Promise<void> {
  const page = panel.page();
  await dragHandle(panel, targetKey).scrollIntoViewIfNeeded();
  await dragHandle(panel, key).scrollIntoViewIfNeeded();
  const from = await dragHandle(panel, key).boundingBox();
  const to = await dragHandle(panel, targetKey).boundingBox();
  if (!from || !to) throw new Error('drag handles not measurable');
  const across = to.x + to.width / 2 - (from.x + from.width / 2);
  const travel = to.y + to.height / 2 - (from.y + from.height / 2);
  const start = await centerDragPath(dragHandle(panel, key), travel);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + across, start.y + travel, { steps: 10 });
  await expectMovedOver(panel, targetKey);
  await page.mouse.up();
}

function propertyRow(panel: Locator, key: string): Locator {
  return panel.locator(`[data-testid="property-row"][data-key="${key}"]`);
}

async function dragCenterOnto(
  handle: Locator,
  row: Locator,
  target: Locator,
  reachedTarget: () => Promise<void>,
): Promise<void> {
  const page = handle.page();
  await target.scrollIntoViewIfNeeded();
  await row.scrollIntoViewIfNeeded();
  const rowBox = await row.boundingBox();
  const targetBox = await target.boundingBox();
  if (!rowBox || !targetBox) throw new Error('rows not measurable');
  const centersApart = targetBox.y + targetBox.height / 2 - (rowBox.y + rowBox.height / 2);
  const { x, y } = await centerDragPath(handle, centersApart);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + centersApart, { steps: 10 });
  await reachedTarget();
  await page.mouse.up();
}

async function dragRowOntoRow(panel: Locator, key: string, targetKey: string): Promise<void> {
  await dragCenterOnto(
    dragHandle(panel, key),
    propertyRow(panel, key),
    propertyRow(panel, targetKey),
    () => expectMovedOver(panel, targetKey),
  );
}

async function moveWithKeyboard(
  panel: Locator,
  key: string,
  arrow: 'ArrowUp' | 'ArrowDown',
  passedKey: string,
): Promise<void> {
  const page = panel.page();
  await liftWithKeyboard(dragHandle(panel, key));
  await afterKeyboardSensorAttaches(page);
  await page.keyboard.press(arrow);
  await expectMovedOver(panel, passedKey);
  await page.keyboard.press('Space');
}

function savedKeys(file: string): readonly string[] | null {
  return readSavedFile(file)?.match(/^\w+(?=: )/gm) ?? null;
}

function readSavedFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/* UPSTREAM(@dnd-kit/core@6.3.1): KeyboardSensor.attach adds its keydown listener in a
   zero-delay setTimeout after the key that lifts the item, so a key sent before that timer
   has run never reaches the sensor. */
function afterKeyboardSensorAttaches(page: Page): Promise<void> {
  return page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

async function liftWithKeyboard(handle: Locator): Promise<void> {
  await handle.focus();
  await handle.page().keyboard.press('Space');
  await expect(handle).toHaveAttribute('aria-pressed', 'true');
}

async function servedSource(page: Page, pageName: string): Promise<string> {
  const response = await page.request.get(documentContentUrl(`${pageName}.md`), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  if (!response.ok()) return `HTTP ${response.status()}`;
  const { content } = (await response.json()) as { content?: unknown };
  return typeof content === 'string' ? content : `no content string: ${JSON.stringify(content)}`;
}

async function seedOnDisk(
  page: Page,
  workerServer: WorkerServer,
  documentPath: string,
  markdown: string,
): Promise<void> {
  await resetContentToFixtureBaseline(workerServer.baseURL, workerServer.contentDir);
  const filePath = join(workerServer.contentDir, `${documentPath}.md`);
  diskSeededFiles.push(filePath);
  writeFileSync(filePath, markdown, 'utf-8');
  const rescan = await page.request.post('/api/test-rescan-files');
  expect(rescan.status()).toBe(200);
  await expect.poll(() => servedSource(page, documentPath)).toBe(markdown);
}

function clientSource(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

async function rewriteOnDisk(
  page: Page,
  workerServer: WorkerServer,
  documentPath: string,
  markdown: string,
): Promise<void> {
  const filePath = join(workerServer.contentDir, `${documentPath}.md`);
  const staging = `${filePath}.staging`;
  diskSeededFiles.push(staging);
  writeFileSync(staging, markdown, 'utf-8');
  renameSync(staging, filePath);
  expect((await page.request.post('/api/test-rescan-files')).status()).toBe(200);
  await expect.poll(() => clientSource(page)).toBe(markdown);
}

async function reconnectAndResync(page: Page): Promise<void> {
  await page.evaluate(() => {
    const provider = window.__activeProvider;
    if (!provider) throw new Error('Active provider is missing');
    provider.configuration.websocketProvider.disconnect();
  });
  await expect.poll(() => page.evaluate(() => window.__activeProvider?.isSynced)).toBe(false);
  await page.evaluate(
    (timeoutMs) =>
      new Promise<void>((resolve, reject) => {
        const provider = window.__activeProvider;
        if (!provider) {
          reject(new Error('Active provider is missing'));
          return;
        }
        const socket = provider.configuration.websocketProvider;
        const finish = (failure: Error | null) => {
          clearTimeout(deadline);
          provider.off('synced', onSynced);
          if (failure === null) resolve();
          else reject(failure);
        };
        const onSynced = () => finish(null);
        const deadline = setTimeout(
          () =>
            finish(
              new Error(
                `No sync ${timeoutMs} ms after reconnecting: socket ${socket.status}, synced ${provider.isSynced}`,
              ),
            ),
          timeoutMs,
        );
        provider.on('synced', onSynced);
        socket
          .connect()
          .catch((error: unknown) =>
            finish(error instanceof Error ? error : new Error(String(error))),
          );
      }),
    30_000,
  );
}

test.describe('PropertyPanel — realtime frontmatter (FR1, FR2, FR4, FR6, FR9)', () => {
  test.afterEach(async ({ page, workerServer }) => {
    const files = diskSeededFiles.splice(0);
    if (files.length === 0) return;
    await page.close();
    const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
    });
    expect(settled.ok, await settled.text()).toBe(true);
    for (const filePath of files) rmSync(filePath, { force: true });
  });

  test('FR2 — renaming a property preserves its position', async ({ page, api }) => {
    const documentPath = `fm-rename-pos-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: BASE_FM_DOC }]);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect(panel).toBeVisible();

    await expect.poll(() => propertyOrder(panel)).toEqual(['title', 'status', 'cluster']);

    await page.getByTestId('property-name-button').filter({ hasText: 'title' }).click();
    const renameInput = page.getByTestId('property-name-rename-input');
    await renameInput.fill('titles');
    await renameInput.press('Enter');

    await expect.poll(() => propertyOrder(panel)).toEqual(['titles', 'status', 'cluster']);
  });

  test('FR4 — drag-to-reorder commits the new order', async ({ page, api }) => {
    const documentPath = `fm-reorder-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: BASE_FM_DOC }]);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect(panel).toBeVisible();

    const handles = panel.getByTestId('property-drag-handle');
    const first = handles.nth(0);
    const second = handles.nth(1);
    const firstBox = await first.boundingBox();
    const secondBox = await second.boundingBox();
    if (!firstBox || !secondBox) throw new Error('drag handles not measurable');

    await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      secondBox.x + secondBox.width / 2,
      secondBox.y + secondBox.height / 2 + 8,
      { steps: 10 },
    );
    await expect(dragAnnouncement(panel)).toContainText('over droppable area status');
    await page.mouse.up();

    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'title', 'cluster']);
  });

  test('FR5 — keyboard drag: space + ArrowDown + space reorders', async ({ page, api }) => {
    const documentPath = `fm-reorder-kbd-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: BASE_FM_DOC }]);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect(panel).toBeVisible();

    const firstHandle = panel.getByTestId('property-drag-handle').nth(0);
    await firstHandle.focus();
    await page.keyboard.press('Space');
    await expect(firstHandle).toHaveAttribute('aria-pressed', 'true');
    await afterKeyboardSensorAttaches(page);
    await page.keyboard.press('ArrowDown');
    await expect(dragAnnouncement(panel)).toContainText('over droppable area status');
    await page.keyboard.press('Space');

    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'title', 'cluster']);
  });

  test('leaving an untouched field keeps the value that someone else saved', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-untouched-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: BASE_FM_DOC }]);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    const fieldOf = (key: string) => panel.getByRole('textbox', { name: `${key} value` });
    await fieldOf('status').click();
    await api.replaceDoc(
      documentPath,
      BASE_FM_DOC.replace('status: draft', 'owner: Alex\nstatus: ready'),
    );
    await expect.poll(() => propertyOrder(panel)).toEqual(['title', 'owner', 'status', 'cluster']);
    await expect(fieldOf('status')).toBeFocused();

    await fieldOf('cluster').fill('design');
    await fieldOf('cluster').press('Enter');

    await expect(fieldOf('status')).toHaveValue('ready');
    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain('owner: Alex\nstatus: ready\ncluster: design\n');
  });

  test('on a skill page a moved property stays, and the file keeps every entry', async ({
    page,
    workerServer,
  }) => {
    test.setTimeout(180_000);
    const folder = join(workerServer.contentDir, '.agents', 'skills', 'ordered-skill');
    const file = join(folder, 'SKILL.md');
    const created = mkdirSync(folder, { recursive: true }) ?? folder;
    let failed = true;
    await withCleanup(async () => {
      writeFileSync(
        file,
        '---\nname: ordered-skill\ndescription: Checks the order.\n42: keep\nlicense: MIT\nowner: Alex\n---\n\n# Ordered skill\n',
      );
      await expect
        .poll(
          async () =>
            JSON.stringify(
              await (
                await page.request.get('/v1/brains/local/skills', {
                  headers: { 'openknowledge-connection-type': 'browser' },
                })
              ).json(),
            ),
          {
            timeout: 20_000,
          },
        )
        .toContain('ordered-skill');
      await page.goto('/#/__skills__/.agents/skills/ordered-skill/SKILL.md');
      const panel = page.getByTestId('property-panel');
      const shown = ['description', 'license', 'owner'];
      const order = async () => (await propertyOrder(panel)).filter((key) => shown.includes(key));
      await expect.poll(order).toEqual(['description', 'license', 'owner']);
      await expect(panel.getByTestId('skill-cost-value')).toBeVisible({ timeout: 90_000 });

      await dragWithMouse(panel, 'owner', 'license');
      await expect.poll(order).toEqual(['description', 'owner', 'license']);

      await moveWithKeyboard(panel, 'description', 'ArrowDown', 'owner');
      await expect.poll(order).toEqual(['owner', 'description', 'license']);
      await expect(dragHandle(panel, 'description')).toBeFocused();

      await expect
        .poll(() => savedKeys(file), { timeout: 20_000 })
        .toEqual(['name', 'owner', '42', 'description', 'license']);
      expect(readFileSync(file, 'utf8')).toContain('\n42: keep\n');
      failed = false;
    }, [
      async () => {
        if (!failed) return;
        const body = await page.screenshot();
        await test.info().attach('skill page before close', { body, contentType: 'image/png' });
      },
      async () => {
        await page.close();
        const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, { method: 'POST' });
        expect(settled.ok, await settled.text()).toBe(true);
        rmSync(created, { recursive: true, force: true });
      },
    ]);
  });

  test('a nested property moved by keyboard shows and saves its new place', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-nested-reorder-${crypto.randomUUID()}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '---\nmetadata:\n  version: 1.0.0\n  author: Alex\n  license: MIT\n---\n\n# Body\n',
      },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    await expect
      .poll(() => propertyOrder(panel))
      .toEqual(['metadata', 'version', 'author', 'license']);

    await moveWithKeyboard(panel, 'license', 'ArrowUp', 'author');

    await expect
      .poll(() => propertyOrder(panel))
      .toEqual(['metadata', 'version', 'license', 'author']);
    await expect(dragHandle(panel, 'license')).toBeFocused();
    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain('metadata:\n  version: 1.0.0\n  license: MIT\n  author: Alex\n');
  });

  test('Enter in a new nested property saves the typed value', async ({ page, api }) => {
    const documentPath = `fm-nested-add-enter-${crypto.randomUUID()}`;
    const markdown = '---\nmetadata:\n  version: 1.0.0\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');

    await panel.getByRole('button', { name: 'Add property to metadata' }).click();
    await panel.getByTestId('add-property-name-input').fill('owner');
    const value = panel.getByRole('textbox', { name: '__add__ value' });
    await value.press('Enter');
    await expect(panel.getByText('Value is required')).toBeVisible();
    expect(await propertyOrder(panel)).toEqual(['metadata', 'version']);
    expect(await servedSource(page, documentPath)).toBe(markdown);

    await value.fill('Alex');
    await value.press('Enter');

    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain('metadata:\n  version: 1.0.0\n  owner: Alex\n');
  });

  test('a nested move keeps an unsaved property in a row that changes place', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-nested-move-draft-${crypto.randomUUID()}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown: '---\nmetadata:\n  a: one\n  child:\n    x: 1\n  b: two\n---\n\n# Body\n',
      },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');

    await expandObjectAndClickAdd(panel, 'child');
    await propertyRow(panel, 'child').getByTestId('add-property-name-input').fill('draft');
    await dragRowOntoRow(panel, 'b', 'child');

    await expect.poll(() => propertyOrder(panel)).toEqual(['metadata', 'a', 'b', 'child', 'x']);
    await expect(propertyRow(panel, 'child').getByTestId('add-property-name-input')).toHaveValue(
      'draft',
    );
    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain('metadata:\n  a: one\n  b: two\n  child:\n');
  });

  test('an unsaved property stays with its list item when the items swap', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-list-swap-draft-${crypto.randomUUID()}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '---\nitems:\n  - name: A\n    details:\n      x: one\n  - details:\n      y: two\n    name: B\n---\n\n# Body\n',
      },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const item = (index: number) =>
      panel.locator(`[data-testid="array-item"][data-index="${index}"]`);

    await expandObjectAndClickAdd(item(0), 'details');
    await item(0).getByTestId('add-property-name-input').fill('draft');
    await dragCenterOnto(
      panel.getByRole('button', { name: 'Drag item 2 to reorder' }),
      item(1),
      item(0),
      () =>
        expect(dragAnnouncement(panel).filter({ hasText: 'Item 2 is over Item 1.' })).toHaveCount(
          1,
        ),
    );

    await expect(item(0).getByText('B', { exact: true })).toBeVisible();
    await expect(item(0).getByTestId('add-property-name-input')).toHaveCount(0);
    await expect(item(1).getByTestId('add-property-name-input')).toHaveValue('draft');
    const value = item(1).getByRole('textbox', { name: '__add__ value' });
    await value.fill('three');
    await value.press('Enter');

    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain(
        'items:\n  - details:\n      y: two\n    name: B\n  - name: A\n    details:\n      x: one\n      draft: three\n',
      );
  });

  test('a refused move keeps an unsaved property in the moved row', async ({ page, api }) => {
    const documentPath = `fm-refused-move-${crypto.randomUUID()}`;
    const markdown =
      '---\nbase: &level reviewed\nother: &level draft\nmeta:\n  status: *level\ngroup:\n  first: &mark one\n  second: &mark two\n  inner:\n    tag: *mark\n  label: plain\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const row = (key: string) => propertyRow(panel, key);
    const refusal = 'This move would change the value of a property';

    await panel.getByRole('button', { name: 'Add property to meta' }).click();
    await row('meta').getByTestId('add-property-name-input').fill('note');
    await expandObjectAndClickAdd(panel, 'inner');
    await row('inner').getByTestId('add-property-name-input').fill('draft');
    await row('meta').evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await dragRowOntoRow(panel, 'meta', 'other');
    await expect(row('meta').getByText(refusal)).toBeVisible();
    await expect(row('meta').getByTestId('add-property-name-input')).toHaveValue('note');
    await panel.evaluate((element) => {
      const heard: string[] = [];
      Object.assign(window, { heardMoveRefusals: heard });
      new MutationObserver((records) => {
        for (const record of records) {
          if (!(record.target instanceof Element)) continue;
          if (!record.target.closest('[data-slot="property-move-announcer"][role="status"]')) {
            continue;
          }
          for (const node of record.addedNodes) heard.push(node.textContent ?? '');
        }
      }).observe(element, { childList: true, subtree: true });
    });
    const heardRefusals = () =>
      page.evaluate(
        (text) =>
          (window as unknown as { heardMoveRefusals: string[] }).heardMoveRefusals.filter(
            (heard) => heard === text,
          ).length,
        refusal,
      );
    await dragRowOntoRow(panel, 'meta', 'other');
    await expect.poll(heardRefusals).toBe(1);
    await dragRowOntoRow(panel, 'meta', 'other');
    await expect.poll(heardRefusals).toBe(2);

    await dragRowOntoRow(panel, 'inner', 'second');
    await expect(row('inner').getByText(refusal)).toBeVisible();
    await expect(row('inner').getByTestId('add-property-name-input')).toHaveValue('draft');
    await dragRowOntoRow(panel, 'inner', 'second');
    await expect.poll(heardRefusals).toBe(3);

    expect(await servedSource(page, documentPath)).toBe(markdown);
    await dragRowOntoRow(panel, 'label', 'first');
    await dragRowOntoRow(panel, 'base', 'meta');
    await expect
      .poll(() => propertyOrder(panel))
      .toEqual([
        'other',
        'meta',
        'status',
        'base',
        'group',
        'label',
        'first',
        'second',
        'inner',
        'tag',
      ]);
    await expect(
      panel.locator('[data-slot="property-move-announcer"]').filter({ hasText: refusal }),
    ).toHaveCount(0);
  });

  test('an unsaved property stays in its list item when someone else edits another item', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-list-peer-edit-draft-${crypto.randomUUID()}`;
    const markdown =
      '---\nitems:\n  - name: A\n    details:\n      x: one\n  - name: B\n    details:\n      y: two\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const item = (index: number) =>
      panel.locator(`[data-testid="array-item"][data-index="${index}"]`);

    await expandObjectAndClickAdd(item(1), 'details');
    await item(1).getByTestId('add-property-name-input').fill('draft');
    await api.replaceDoc(
      documentPath,
      markdown.replace(
        'name: A\n    details:\n      x: one',
        'name: B\n    details:\n      y: two',
      ),
    );
    await expect(item(0).getByText('B', { exact: true })).toBeVisible();

    await expect(item(0).getByTestId('add-property-name-input')).toHaveCount(0);
    await expect(item(1).getByTestId('add-property-name-input')).toHaveValue('draft');
    const value = item(1).getByRole('textbox', { name: '__add__ value' });
    await value.fill('three');
    await value.press('Enter');

    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain(
        'items:\n  - name: B\n    details:\n      y: two\n  - name: B\n    details:\n      y: two\n      draft: three\n',
      );
  });

  test('a refused nested edit keeps what you typed and the drafts inside the row', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-refused-nested-edit-${crypto.randomUUID()}`;
    const markdown =
      '---\nitems:\n  - name: A\n    meta:\n      x: one\n  - null\n  - name: B\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const item = (index: number) =>
      panel.locator(`[data-testid="array-item"][data-index="${index}"]`);
    const refusal =
      'This change cannot be checked here. Copy what you typed, then make the change in source mode.';

    await expandObjectAndClickAdd(item(0), 'meta');
    await item(0).getByTestId('add-property-name-input').fill('draft');
    const name = item(1).getByRole('textbox', { name: 'name value' });
    await name.fill('C');
    await name.press('Tab');
    await expect(item(1).getByText(refusal)).toBeVisible();
    await expect(name).toHaveValue('C');

    await item(0).getByRole('button', { name: 'Remove meta' }).click();
    await expect(item(0).getByText(refusal)).toBeVisible();
    await expect(item(0).getByTestId('add-property-name-input')).toHaveValue('draft');

    expect(await servedSource(page, documentPath)).toBe(markdown);
  });

  test('a refused change to a list with a null item keeps what you typed and the list', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-refused-list-${crypto.randomUUID()}`;
    const markdown =
      '---\nstatus: [draft, null, done]\nitems:\n  - name: A\n  - null\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const status = propertyRow(panel, 'status');
    const refusal =
      'This change cannot be checked here. Copy what you typed, then make the change in source mode.';

    const items = propertyRow(panel, 'items');
    await expect(items.getByRole('button', { name: 'Remove item 1' })).toBeVisible();
    const chip = status.getByRole('textbox', { name: 'status value' });
    await chip.fill('next');
    await chip.press('Enter');
    await expect(status.getByText(refusal)).toBeVisible();
    await expect(chip).toHaveValue('next');

    await status.getByRole('button', { name: 'status type: List. Click to change.' }).click();
    await page.getByRole('menuitemradio', { name: 'Text' }).click();
    await expect(status.getByText(refusal)).toBeVisible();
    await expect(status.getByTestId('list-widget')).toBeVisible();
    await expect(chip).toHaveValue('next');

    await items.getByRole('button', { name: 'Remove item 1' }).click();
    await expect(items.getByText(refusal)).toBeVisible();

    expect(await servedSource(page, documentPath)).toBe(markdown);
  });

  test('adding or removing a list item keeps the drafts of the other items', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-list-add-remove-draft-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: '---\nitems:\n  - {}\n---\n\n# Body\n' }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const item = (index: number) =>
      panel.locator(`[data-testid="array-item"][data-index="${index}"]`);

    await item(0).getByRole('button', { name: 'Add property to items[0]' }).click();
    await item(0).getByTestId('add-property-name-input').fill('first');
    await panel.getByRole('button', { name: 'Add item to items' }).click();
    await expect(item(1)).toBeVisible();
    await expect(item(0).getByTestId('add-property-name-input')).toHaveValue('first');
    await expect(item(1).getByTestId('add-property-name-input')).toHaveCount(0);

    await item(0).getByRole('button', { name: 'Remove item 1' }).click();
    await expect(item(1)).toHaveCount(0);
    await expect(item(0).getByTestId('add-property-name-input')).toHaveCount(0);
    await expect.poll(() => servedSource(page, documentPath)).toContain('items:\n  - {}\n---');
  });

  test('an unsaved property follows its list item when someone else reorders the items', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-list-peer-move-draft-${crypto.randomUUID()}`;
    const markdown =
      '---\nitems:\n  - name: A\n    details:\n      x: one\n  - name: B\n    details:\n      y: two\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const item = (index: number) =>
      panel.locator(`[data-testid="array-item"][data-index="${index}"]`);

    await expandObjectAndClickAdd(item(0), 'details');
    await item(0).getByTestId('add-property-name-input').fill('draft');
    await api.replaceDoc(
      documentPath,
      '---\nitems:\n  - name: B\n    details:\n      y: two\n  - name: A\n    details:\n      x: one\n---\n\n# Body\n',
    );
    await expect(item(0).getByText('B', { exact: true })).toBeVisible();

    await expect(item(0).getByTestId('add-property-name-input')).toHaveCount(0);
    await expect(item(1).getByTestId('add-property-name-input')).toHaveValue('draft');
    const value = item(1).getByRole('textbox', { name: '__add__ value' });
    await value.fill('three');
    await value.press('Enter');

    await expect
      .poll(() => servedSource(page, documentPath))
      .toContain('  - name: A\n    details:\n      x: one\n      draft: three\n');
  });

  test('an unsaved property stays with its list item when someone else removes an item', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-list-peer-remove-draft-${crypto.randomUUID()}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown: '---\nitems:\n  - name: A\n  - name: B\n  - name: A\n---\n\n# Body\n',
      },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    const item = (index: number) =>
      panel.locator(`[data-testid="array-item"][data-index="${index}"]`);

    await item(0).getByRole('button', { name: 'Add property to items[0]' }).click();
    await item(0).getByTestId('add-property-name-input').fill('fromA');
    await item(1).getByRole('button', { name: 'Add property to items[1]' }).click();
    await item(1).getByTestId('add-property-name-input').fill('fromB');
    await api.replaceDoc(documentPath, '---\nitems:\n  - name: B\n  - name: A\n---\n\n# Body\n');
    await expect(item(2)).toHaveCount(0);

    await expect(item(0).getByRole('textbox', { name: 'name value' })).toHaveValue('B');
    await expect(item(0).getByTestId('add-property-name-input')).toHaveValue('fromB');
    await expect(item(1).getByRole('textbox', { name: 'name value' })).toHaveValue('A');
    await expect(item(1).getByTestId('add-property-name-input')).toHaveCount(0);
  });

  test('a click or an arrow key on a grip opens Move up and Move down, and focus returns to the grip', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-reorder-menu-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: BASE_FM_DOC }]);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect(panel).toBeVisible();

    const grip = panel.getByRole('button', { name: 'Drag title to reorder' });
    await grip.click();
    const menu = page.getByRole('menu', { name: 'Move title' });
    await expect(menu.getByRole('menuitem', { name: 'Move up', exact: true })).toBeDisabled();
    await menu.getByRole('menuitem', { name: 'Move down', exact: true }).click();

    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'title', 'cluster']);
    await expect(menu).toHaveCount(0);
    await expect(grip).toBeFocused();
    await expect
      .poll(() => servedSource(page, documentPath))
      .toMatch(/^---\nstatus: draft\ntitle: Initial\ncluster: research\n---/);

    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem', { name: 'Move up', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => propertyOrder(panel)).toEqual(['title', 'status', 'cluster']);
    await expect(grip).toBeFocused();

    await liftWithKeyboard(grip);
    await afterKeyboardSensorAttaches(page);
    await page.keyboard.press('ArrowDown');
    await expect(dragAnnouncement(panel)).toContainText('over droppable area status');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'title', 'cluster']);
    await expect(grip).toBeFocused();

    await page.keyboard.press('ArrowUp');
    await expect(menu.getByRole('menuitem', { name: 'Move down', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'cluster', 'title']);
  });

  test('a move from the menu that would change a value is refused, and the row says why', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-menu-refused-${crypto.randomUUID()}`;
    const markdown =
      '---\nbase: &level reviewed\nother: &level draft\nmeta:\n  status: *level\n---\n\n# Body\n';
    await api.seedDocs([{ name: documentPath, markdown }]);
    await page.goto(`/#/${documentPath}.md`);
    const panel = page.getByTestId('property-panel');
    await expect(propertyRow(panel, 'meta')).toBeVisible();

    await panel.getByRole('button', { name: 'Drag meta to reorder' }).click();
    await page
      .getByRole('menu', { name: 'Move meta' })
      .getByRole('menuitem', { name: 'Move up', exact: true })
      .click();

    await expect(
      propertyRow(panel, 'meta').getByText('This move would change the value of a property'),
    ).toBeVisible();
    expect(await clientSource(page)).toBe(markdown);
    expect(await servedSource(page, documentPath)).toBe(markdown);
  });

  test('a drag that another edit interrupts is cancelled and moves nothing', async ({
    page,
    api,
  }) => {
    const documentPath = `fm-reorder-stale-${crypto.randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: BASE_FM_DOC }]);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect.poll(() => propertyOrder(panel)).toEqual(['title', 'status', 'cluster']);

    const grip = panel.getByRole('button', { name: 'Drag title to reorder' });
    await liftWithKeyboard(grip);
    const edited = BASE_FM_DOC.replace(
      'cluster: research\n',
      'cluster: research\npriority: high\n',
    );
    await api.replaceDoc(documentPath, edited);
    await expect
      .poll(() => propertyOrder(panel))
      .toEqual(['title', 'status', 'cluster', 'priority']);
    await afterKeyboardSensorAttaches(page);
    await page.keyboard.press('ArrowDown');
    await expect(dragAnnouncement(panel)).toContainText('over droppable area status');
    await page.keyboard.press('Space');

    await expect(dragAnnouncement(panel)).toContainText('Dragging was cancelled');
    await expect(grip).not.toHaveAttribute('aria-pressed', 'true');
    expect(await propertyOrder(panel)).toEqual(['title', 'status', 'cluster', 'priority']);
    expect(await clientSource(page)).toBe(edited);
    expect(await servedSource(page, documentPath)).toBe(edited);
  });

  test('a drag of a repeated name is cancelled when another edit changes its entry', async ({
    page,
    workerServer,
  }) => {
    const documentPath = `fm-reorder-dup-edit-${crypto.randomUUID()}`;
    const markdown = '---\nstatus: draft\nowner: Alex\nstatus: final\n---\n# Body\n';
    await seedOnDisk(page, workerServer, documentPath, markdown);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'owner', 'status']);

    const grip = panel.getByTestId('property-drag-handle').first();
    await liftWithKeyboard(grip);
    const edited = markdown.replace('status: draft', 'status: review');
    await rewriteOnDisk(page, workerServer, documentPath, edited);
    await afterKeyboardSensorAttaches(page);
    await page.keyboard.press('ArrowDown');
    await expect(dragAnnouncement(panel)).toContainText('over droppable area owner');
    await page.keyboard.press('Space');

    await expect(dragAnnouncement(panel)).toContainText('Dragging was cancelled');
    expect(await clientSource(page)).toBe(edited);
    expect(await servedSource(page, documentPath)).toBe(edited);
  });

  test('a drag of a repeated name still moves after a first paragraph and a reconnect', async ({
    page,
    workerServer,
  }) => {
    const documentPath = `fm-reorder-dup-resync-${crypto.randomUUID()}`;
    const markdown = '---\nstatus: draft\nowner: Alex\nstatus: final\n---';
    await seedOnDisk(page, workerServer, documentPath, markdown);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'owner', 'status']);

    const grip = panel.getByTestId('property-drag-handle').first();
    await liftWithKeyboard(grip);
    const withParagraph = `${markdown}\n\nA paragraph added during the drag.\n`;
    await rewriteOnDisk(page, workerServer, documentPath, withParagraph);
    await reconnectAndResync(page);
    await expect(grip).toHaveAttribute('aria-pressed', 'true');
    await afterKeyboardSensorAttaches(page);
    await page.keyboard.press('ArrowDown');
    await expect(dragAnnouncement(panel)).toContainText('over droppable area owner');
    await page.keyboard.press('Space');

    await expect(dragAnnouncement(panel)).toContainText('was dropped over droppable area owner');
    const moved = withParagraph.replace(
      'status: draft\nowner: Alex\n',
      'owner: Alex\nstatus: draft\n',
    );
    await expect.poll(() => clientSource(page)).toBe(moved);
    const filePath = join(workerServer.contentDir, `${documentPath}.md`);
    await expect.poll(() => readSavedFile(filePath), { timeout: 15_000 }).toBe(moved);
  });

  test('a drag across another entry with the same name is cancelled', async ({
    page,
    workerServer,
  }) => {
    const documentPath = `fm-reorder-dup-cross-${crypto.randomUUID()}`;
    const markdown =
      '---\nstatus: draft\nowner: Alex\nstatus: final\npriority: high\n---\n# Body\n';
    await seedOnDisk(page, workerServer, documentPath, markdown);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect
      .poll(() => propertyOrder(panel))
      .toEqual(['status', 'owner', 'status', 'priority']);

    const grip = panel.getByTestId('property-drag-handle').first();
    await liftWithKeyboard(grip);
    await afterKeyboardSensorAttaches(page);
    for (const passed of ['owner', 'status', 'priority']) {
      await page.keyboard.press('ArrowDown');
      await expect(dragAnnouncement(panel)).toContainText(`over droppable area ${passed}`);
    }
    await page.keyboard.press('Space');

    await expect(dragAnnouncement(panel)).toContainText('Dragging was cancelled');
    expect(await propertyOrder(panel)).toEqual(['status', 'owner', 'status', 'priority']);
    expect(await clientSource(page)).toBe(markdown);
    expect(await servedSource(page, documentPath)).toBe(markdown);
  });

  test('FR6 — duplicate names render with a marker on each row', async ({ page, workerServer }) => {
    const documentPath = `fm-dup-name-${crypto.randomUUID()}`;
    await seedOnDisk(
      page,
      workerServer,
      documentPath,
      '---\ntitle: First\ntitle: Second\n---\n# Body\n',
    );
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect(panel).toBeVisible();

    const dupMarkers = panel.locator('[data-testid="property-duplicate-marker"]');
    await expect(dupMarkers).toHaveCount(2);
  });

  test('FR9 — malformed YAML region surfaces an inline banner', async ({ page, workerServer }) => {
    const documentPath = `fm-malformed-${crypto.randomUUID()}`;
    await seedOnDisk(page, workerServer, documentPath, '---\n: : : invalid\n---\n# Body\n');
    await page.goto(`/#/${documentPath}.md`);

    const banner = page.getByTestId('property-panel-yaml-error');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      'properties block at the top of this doc has a formatting error',
    );
  });
});

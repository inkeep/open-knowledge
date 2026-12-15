import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';
import { browserTabSessionStorageKey } from './_helpers/tab-session-storage-key.ts';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

function holdScheduledRendering(page: Page) {
  return page.evaluateHandle(() => {
    const deliver = MessagePort.prototype.postMessage;
    const pending: (() => void)[] = [];
    MessagePort.prototype.postMessage = new Proxy(deliver, {
      apply(target, port, args) {
        if (args.length === 1 && args[0] === null) {
          pending.push(() => Reflect.apply(target, port, args));
          return;
        }
        return Reflect.apply(target, port, args);
      },
    });
    return {
      held: () => pending.length,
      release() {
        MessagePort.prototype.postMessage = deliver;
        for (const send of pending.splice(0)) send();
      },
    };
  });
}

test('the page a switch is leaving takes no click or typing while it is still on screen', async ({
  page,
  api,
}) => {
  const leaving = 'Morning';
  const destination = 'Evening walk';
  await api.seedDocs([
    { name: 'morning-note', markdown: `# ${leaving}` },
    { name: 'evening-note', markdown: `# ${destination}` },
  ]);
  await page.goto('/');

  const heading = (name: string) =>
    page.locator('.ProseMirror').getByRole('heading', { name, exact: true });
  for (const [file, name] of [
    ['evening-note.md', destination],
    ['morning-note.md', leaving],
  ] as const) {
    await page.getByRole('treeitem', { name: file, exact: true }).click();
    await expect(heading(name)).toBeInViewport();
  }
  const leavingEditor = await page
    .locator('.ProseMirror', { has: page.getByRole('heading', { name: leaving, exact: true }) })
    .elementHandle();
  if (leavingEditor === null) throw new Error('Setup: the leaving page has no editor');

  const hold = await holdScheduledRendering(page);
  try {
    await page.getByRole('treeitem', { name: 'evening-note.md', exact: true }).click();
    await expect(
      page.locator('[data-editor-tab-sortable][data-active-tab="true"]'),
      'Setup: the tab never named the destination',
    ).toContainText('evening-note');
    expect(
      await hold.evaluate((reader) => reader.held()),
      'Setup: no deferred rendering was held',
    ).toBeGreaterThan(0);
    await expect(heading(leaving), 'Setup: the leaving page left the screen').toBeVisible();
    await expect(heading(destination)).toBeHidden();

    const box = await heading(leaving).boundingBox();
    if (box === null) throw new Error('Setup: the leaving heading has no box');
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    expect(
      await heading(leaving).evaluate((node, { x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return (
          hit !== null &&
          (node.contains(hit) || (hit.contains(node) && node.closest('[inert]') !== null))
        );
      }, point),
      'Setup: something covers the leaving page where the click lands',
    ).toBe(true);
    await page.mouse.click(point.x, point.y);
    await page.keyboard.type('typed during the switch');

    const received = await leavingEditor.evaluate((editor) => ({
      text: editor.textContent,
      focused: editor.contains(document.activeElement),
    }));
    expect(received).toEqual({ text: leaving, focused: false });
  } finally {
    await hold.evaluate((reader) => reader.release());
    await hold.dispose();
  }

  await expect(heading(destination)).toBeVisible();
  await heading(destination).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' later');
  await expect(heading(`${destination} later`)).toBeVisible();
  await expect(heading(leaving)).toBeHidden();
});

test('the page a keyboard tab switch is leaving takes no typing while it is still on screen', async ({
  page,
  api,
  workerServer,
}) => {
  const leaving = 'Morning';
  const destination = 'Evening walk';
  await api.seedDocs([
    { name: 'morning-note', markdown: `# ${leaving}` },
    { name: 'evening-note', markdown: `# ${destination}` },
  ]);
  const storageKey = await browserTabSessionStorageKey(workerServer.baseURL);
  await page.addInitScript(
    ({ key }) => {
      window.localStorage.setItem(
        key,
        JSON.stringify({
          updatedAt: '2026-05-12T00:00:00.000Z',
          panes: [
            {
              id: 'pane-main',
              openTabs: ['morning-note.md', 'evening-note.md'],
              pinnedTabIds: [],
              activeTabId: 'morning-note.md',
              size: 100,
            },
          ],
          focusedPaneId: 'pane-main',
        }),
      );
    },
    { key: storageKey },
  );
  await page.goto('/#/morning-note.md');

  const heading = (name: string) =>
    page.locator('.ProseMirror').getByRole('heading', { name, exact: true });
  const activeTab = page.locator('[data-editor-tab-sortable][data-active-tab="true"]');
  await expect(heading(leaving)).toBeInViewport();
  await page.keyboard.press('Control+Tab');
  await expect(activeTab).toContainText('evening-note');
  await expect(heading(destination)).toBeInViewport();
  await page.keyboard.press('Control+Tab');
  await expect(activeTab).toContainText('morning-note');
  await expect(heading(leaving)).toBeInViewport();

  const leavingEditor = await page
    .locator('.ProseMirror', { has: page.getByRole('heading', { name: leaving, exact: true }) })
    .elementHandle();
  if (leavingEditor === null) throw new Error('Setup: the leaving page has no editor');
  await heading(leaving).click();
  await page.keyboard.press('End');
  expect(
    await leavingEditor.evaluate((editor) => editor.contains(document.activeElement)),
    'Setup: the leaving editor never held focus',
  ).toBe(true);

  const hold = await holdScheduledRendering(page);
  try {
    await page.keyboard.press('Control+Tab');
    await expect(activeTab, 'Setup: the tab never named the destination').toContainText(
      'evening-note',
    );
    expect(
      await hold.evaluate((reader) => reader.held()),
      'Setup: no deferred rendering was held',
    ).toBeGreaterThan(0);
    await expect(heading(leaving), 'Setup: the leaving page left the screen').toBeVisible();
    await expect(heading(destination)).toBeHidden();

    await page.keyboard.type('typed during the switch');

    const received = await leavingEditor.evaluate((editor) => ({
      text: editor.textContent,
      focused: editor.contains(document.activeElement),
    }));
    expect(received).toEqual({ text: leaving, focused: false });
  } finally {
    await hold.evaluate((reader) => reader.release());
    await hold.dispose();
  }

  await expect(heading(destination)).toBeVisible();
  await heading(destination).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' later');
  await expect(heading(`${destination} later`)).toBeVisible();
});

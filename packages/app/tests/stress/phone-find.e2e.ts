import type { Locator, Page } from '@playwright/test';
import { expect, test } from './_helpers/fixtures.ts';
import { servedModuleRoute } from './_helpers/prebuilt/served-modules.ts';
import { waitForActiveProviderSynced } from './_helpers/provider.ts';

const PHONE = { width: 440, height: 763 } as const;
const ZOOMED_PHONE = { width: 230, height: 436 } as const;
const NARROWER_ZOOMED_PHONE = { width: 201, height: 437 } as const;
const SOURCE_EDITOR = 'src/editor/SourceEditor.tsx';
const TABLET = { width: 1180, height: 820 } as const;
const NARROW_PHONE = { width: 251, height: 763 } as const;

test.use({ hasTouch: true, isMobile: true, viewport: PHONE });

async function openDoc(page: Page, documentPath: string, text: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(text);
}

const toolbarButton = (page: Page, name: string): Locator =>
  page.getByTestId('editor-toolbar').getByRole('button', { name, exact: true });

async function expectOnScreen(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  const screen = page.viewportSize();
  if (screen === null) throw new Error('the page has no viewport');
  const { left, right, top, bottom } = await target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
  });
  expect(left).toBeGreaterThanOrEqual(0);
  expect(top).toBeGreaterThanOrEqual(0);
  expect(right).toBeLessThanOrEqual(screen.width);
  expect(bottom).toBeLessThanOrEqual(screen.height);
}

async function settledMenu(page: Page): Promise<Locator> {
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu).not.toHaveAttribute('data-starting-style');
  await expect
    .poll(() =>
      menu.evaluate((element) =>
        element
          .getAnimations({ subtree: true })
          .some((animation) => animation.playState === 'running'),
      ),
    )
    .toBe(false);
  return menu;
}

async function openMenuSettled(page: Page): Promise<Locator> {
  await toolbarButton(page, 'More actions').tap();
  return settledMenu(page);
}

async function openFindFromMenu(page: Page): Promise<void> {
  const menu = await openMenuSettled(page);
  await menu.getByRole('menuitem', { name: 'Find and replace', exact: true }).tap();
}

async function openMarkdownSourceFromMenu(page: Page): Promise<void> {
  const menu = await openMenuSettled(page);
  await menu.getByRole('menuitemcheckbox', { name: 'Markdown editor', checked: false }).tap();
}

async function pointerSwitch(page: Page): Promise<(enabled: boolean) => Promise<void>> {
  const session = await page.context().newCDPSession(page);
  return async (enabled) => {
    await session.send('Emulation.setTouchEmulationEnabled', { enabled, maxTouchPoints: 1 });
    await expect
      .poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches))
      .toBe(enabled);
  };
}

async function expectNoZoomOnFocus(field: Locator): Promise<void> {
  expect(
    await field.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
  ).toBeGreaterThanOrEqual(16);
}

async function focusDuringTap(page: Page): Promise<() => Promise<string | undefined>> {
  await page.evaluate(() => {
    window.addEventListener('click', () => {
      const bar = document.activeElement?.closest('[data-testid="find-replace-bar"]');
      document.documentElement.dataset.focusDuringTap = bar ? 'find bar' : 'elsewhere';
    });
  });
  return () => page.evaluate(() => document.documentElement.dataset.focusDuringTap);
}

test('a tap in More actions opens find in the visual editor and in Markdown source', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Find page', markdown: '# Find page\n\nWord and word.\n' }]);
  await openDoc(page, 'Find page', 'Word and word.');
  await expect(toolbarButton(page, 'Find and replace')).toHaveCount(0);
  const focusAtTap = await focusDuringTap(page);

  await openFindFromMenu(page);
  expect(await focusAtTap()).toBe('find bar');
  const bar = page.getByTestId('find-replace-bar');
  const find = bar.getByRole('textbox', { name: 'Find' });
  await expect(find).toBeFocused();
  await expectNoZoomOnFocus(find);
  await page.keyboard.type('word');
  await expect(bar).toHaveAttribute('data-find-total', '2');
  await expectOnScreen(page, bar);
  await bar.getByRole('button', { name: 'Close find' }).tap();
  await expect(bar).toHaveCount(0);

  await openMarkdownSourceFromMenu(page);
  await expect(page.locator('.source-editor .cm-content')).toBeVisible();
  await openFindFromMenu(page);
  const panel = page.locator('.source-editor .cm-search');
  const sourceFind = panel.getByRole('textbox', { name: 'Find' });
  await expect(sourceFind).toBeFocused();
  await expectNoZoomOnFocus(sourceFind);
  await page.keyboard.type('word');
  await expect(page.locator('.source-editor .cm-searchMatch')).toHaveCount(2);
  for (const control of await panel.locator('input, button').all())
    await expectOnScreen(page, control);
});

test('find opens from the More actions menu when a 230 px wide screen leaves no room for its button', async ({
  page,
  api,
}) => {
  await page.setViewportSize(ZOOMED_PHONE);
  await api.seedDocs([{ name: 'Find page', markdown: 'Word and word.\n' }]);
  await openDoc(page, 'Find page', 'Word and word.');

  const focusAtTap = await focusDuringTap(page);
  await toolbarButton(page, 'More actions').tap();
  await page.getByRole('menuitem', { name: 'Find and replace', exact: true }).tap();
  expect(await focusAtTap()).toBe('find bar');
  await expect(page.getByRole('menu')).toHaveCount(0);
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar.getByRole('textbox', { name: 'Find' })).toBeFocused();
  await page.keyboard.type('word');
  await expect(bar).toHaveAttribute('data-find-total', '2');
  await expectOnScreen(page, bar);
});

test('an open More actions menu keeps its items and its focus until it closes when the device switches to a mouse', async ({
  page,
  api,
}) => {
  await page.setViewportSize(NARROWER_ZOOMED_PHONE);
  await api.seedDocs([{ name: 'Find page', markdown: 'Word and word.\n' }]);
  await openDoc(page, 'Find page', 'Word and word.');
  await openMarkdownSourceFromMenu(page);
  await expect(page.locator('.source-editor .cm-content')).toBeVisible();
  const setTouch = await pointerSwitch(page);

  const menu = await openMenuSettled(page);
  const findItem = menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
  const exportItem = menu.getByRole('menuitem', { name: 'Copy page', exact: true });
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowUp');
  await expect(findItem).toBeFocused();
  await setTouch(false);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(findItem).toBeFocused();
  await expect(toolbarButton(page, 'More actions')).toHaveAttribute('aria-expanded', 'true');
  await expect(menu).not.toHaveAttribute('data-ending-style');
  await page.keyboard.press('ArrowDown');
  await expect(exportItem).toBeFocused();
  await expect(exportItem).toHaveAttribute('data-highlighted', '');
  await expect(findItem).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(toolbarButton(page, 'Copy page')).toBeVisible();
  await expect(toolbarButton(page, 'More actions')).toHaveCount(0);
  await expect(toolbarButton(page, 'Find and replace')).toHaveCount(0);

  await setTouch(true);
  await expect(toolbarButton(page, 'More actions')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('a More actions menu that a mouse opens does not offer Find and replace until it closes, and a touch reopen offers it', async ({
  page,
  api,
}) => {
  await page.setViewportSize({ width: 150, height: 437 });
  await api.seedDocs([{ name: 'Find page', markdown: 'Word and word.\n' }]);
  await openDoc(page, 'Find page', 'Word and word.');
  const setTouch = await pointerSwitch(page);
  await setTouch(false);

  await toolbarButton(page, 'More actions').click();
  const menu = await settledMenu(page);
  const exportItem = menu.getByRole('menuitem', { name: 'Copy page', exact: true });
  const findItem = menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
  await page.keyboard.press('ArrowDown');
  await expect(exportItem).toBeFocused();
  await expect(menu.getByRole('menuitem', { name: 'Add properties', exact: true })).toBeVisible();
  await expect(findItem).toHaveCount(0);

  await setTouch(true);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(findItem).toHaveCount(0);
  await expect(exportItem).toBeFocused();

  const slowExit = await page.addStyleTag({
    content: '[role="menu"][data-closed] { animation-duration: 600s !important; }',
  });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('data-ending-style', '');
  await toolbarButton(page, 'More actions').tap();
  await expect(menu).not.toHaveAttribute('data-ending-style');
  await expect(toolbarButton(page, 'More actions')).toHaveAttribute('aria-expanded', 'true');
  await expect(findItem).toBeVisible();

  await slowExit.evaluate((style) => style.remove());
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  const reopened = await openMenuSettled(page);
  await expect(
    reopened.getByRole('menuitem', { name: 'Find and replace', exact: true }),
  ).toBeVisible();
});

test('every row of More actions centers its icon and its label on touch', async ({ page, api }) => {
  await page.setViewportSize(NARROWER_ZOOMED_PHONE);
  await api.seedDocs([{ name: 'Find page', markdown: 'Word and word.\n' }]);
  await openDoc(page, 'Find page', 'Word and word.');
  const menu = await openMenuSettled(page);
  const rows = menu.locator('[role="menuitem"], [role="menuitemcheckbox"]');
  await expect(rows).toHaveText([
    'Copy page',
    'Add properties',
    'Find and replace',
    /Markdown editor$/,
  ]);
  const offsets = await rows.evaluateAll((items) =>
    items.map((item) => {
      const row = item.getBoundingClientRect();
      const middle = row.top + row.height / 2;
      const icon = item.querySelector('svg')?.getBoundingClientRect();
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT, (node) =>
        node.textContent?.trim() && !node.parentElement?.closest('svg')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
      );
      const labelText = walker.nextNode();
      const range = document.createRange();
      if (labelText !== null) range.selectNodeContents(labelText);
      const text = labelText === null ? null : range.getBoundingClientRect();
      return {
        name: item.getAttribute('aria-label') ?? item.textContent?.trim(),
        icon: icon === undefined ? null : Math.abs(icon.top + icon.height / 2 - middle),
        label: text === null ? null : Math.abs(text.top + text.height / 2 - middle),
        height: row.height,
      };
    }),
  );
  for (const offset of offsets) {
    expect(offset.icon, `${offset.name} icon`).not.toBeNull();
    expect(offset.icon ?? Number.POSITIVE_INFINITY, `${offset.name} icon`).toBeLessThanOrEqual(1);
    expect(offset.label ?? Number.POSITIVE_INFINITY, `${offset.name} label`).toBeLessThanOrEqual(1);
    expect(offset.height, `${offset.name} height`).toBe(offsets[0]?.height);
  }
});

test('find waits for the Markdown source editor that it opens in', async ({ page, api }) => {
  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  await page.route(servedModuleRoute(SOURCE_EDITOR), async (route) => {
    requested.resolve();
    await released.promise;
    await route.continue();
  });
  try {
    await api.seedDocs([{ name: 'Find page', markdown: 'Word and word.\n' }]);
    await openDoc(page, 'Find page', 'Word and word.');
    const findItem = (menu: Locator) =>
      menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
    await expect(findItem(await openMenuSettled(page))).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    await openMarkdownSourceFromMenu(page);
    await requested.promise;
    const menu = await openMenuSettled(page);
    await expect(findItem(menu)).toBeDisabled();

    released.resolve();
    await expect(findItem(menu)).toBeEnabled();
    await findItem(menu).tap();
    await expect(
      page.locator('.source-editor .cm-search').getByRole('textbox', { name: 'Find' }),
    ).toBeFocused();
  } finally {
    released.resolve();
  }
});

test('the action follows the primary pointer of a convertible device', async ({ page, api }) => {
  await page.setViewportSize(TABLET);
  await api.seedDocs([{ name: 'Find page', markdown: 'Word and word.\n' }]);
  await openDoc(page, 'Find page', 'Word and word.');
  const openFind = toolbarButton(page, 'Find and replace');
  await expect(openFind).toBeVisible();
  const session = await page.context().newCDPSession(page);
  const setTouch = (enabled: boolean) =>
    session.send('Emulation.setTouchEmulationEnabled', { enabled, maxTouchPoints: 1 });

  await setTouch(false);
  await expect(openFind).toHaveCount(0);

  await setTouch(true);
  await expect(openFind).toBeVisible();
});

test('a switch to a mouse gives the room of Find and replace back to Copy page and Add properties', async ({
  page,
  api,
}) => {
  await page.setViewportSize(NARROW_PHONE);
  await api.seedDocs([{ name: 'Room page', markdown: 'Word and word.\n' }]);
  await openDoc(page, 'Room page', 'Word and word.');
  await expect(toolbarButton(page, 'More actions')).toBeVisible();
  await expect(toolbarButton(page, 'Copy page')).toHaveCount(0);
  const setTouch = await pointerSwitch(page);

  await setTouch(false);
  await expect(toolbarButton(page, 'Copy page')).toBeVisible();
  await expect(toolbarButton(page, 'Add properties')).toBeVisible();
  await expect(toolbarButton(page, 'More actions')).toHaveCount(0);
});

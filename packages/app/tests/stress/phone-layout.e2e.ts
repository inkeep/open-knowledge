import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  MINIMUM_CONTRAST_RATIO,
  renderedContrast,
} from '../../../../test-support/rendered-contrast.test-helper.ts';
import { withCleanup } from '../with-cleanup.test-helper';
import { expect, test } from './_helpers/fixtures.ts';
import { isBrainMutationResponse, selectText } from './_helpers/index.ts';
import { waitForActiveProviderSynced } from './_helpers/provider.ts';
import { browserTabSessionStorageKey } from './_helpers/tab-session-storage-key.ts';

const PHONE = { width: 440, height: 763 } as const;

test.use({ hasTouch: true, isMobile: true, viewport: PHONE });

const editorOf = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)').first();

const treeRow = (files: Locator, path: string) =>
  files.getByRole('treeitem').and(files.locator(`[data-item-path="${path}"]`));

async function openDoc(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await expect(
    page.locator(`[data-editor-tab-id="${documentPath}.md"][data-active-tab="true"]`),
  ).toBeAttached();
  await waitForActiveProviderSynced(page);
}

async function openFiles(page: Page): Promise<Locator> {
  await page.locator('[data-sidebar="trigger"]').tap();
  return page.locator('[data-files-cover]');
}

async function expectShown(target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  const opacity = await target.evaluate((element) => {
    const canvas = new OffscreenCanvas(1, 1).getContext('2d');
    if (canvas === null) throw new Error('This browser gives no drawing context');
    canvas.fillStyle = getComputedStyle(element).color;
    canvas.fillRect(0, 0, 1, 1);
    let product = canvas.getImageData(0, 0, 1, 1).data[3] / 255;
    for (let node: Node | null = element; node !== null; ) {
      if (node instanceof Element) product *= Number(getComputedStyle(node).opacity);
      node = node instanceof ShadowRoot ? node.host : node.parentNode;
    }
    return product;
  });
  expect(opacity).toBeGreaterThan(0.3);
}

async function centerOf(target: Locator): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (box === null) throw new Error('The target has no box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function expectOneLine(controls: readonly Locator[]): Promise<void> {
  const centers = await Promise.all(controls.map(centerOf));
  expect(centers.length).toBeGreaterThan(1);
  const heights = centers.map(({ y }) => y);
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(4);
}

async function tapRowMenuButton(page: Page, row: Locator): Promise<void> {
  const button = row.locator('[data-item-action-affordance]');
  await expectShown(button);
  const { x, y } = await centerOf(button);
  await page.touchscreen.tap(x, y);
}

const dragHandle = (page: Page, key: string) =>
  page.getByRole('button', { name: `Drag ${key} to reorder` });

async function expectMovedOver(page: Page, key: string, targetKey: string): Promise<void> {
  const announcement = new RegExp(
    `^Draggable item ${key} \\d+ was moved over droppable area ${targetKey} \\d+\\.$`,
  );
  await expect(page.getByText(announcement)).toBeAttached();
}

async function touchDrag(page: Page, key: string, targetKey: string): Promise<void> {
  const start = await centerOf(dragHandle(page, key));
  const end = await centerOf(dragHandle(page, targetKey));
  const session = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', share: number) =>
    session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints:
        type === 'touchEnd' ? [] : [{ x: start.x, y: start.y + (end.y - start.y) * share }],
    });
  try {
    await touch('touchStart', 0);
    for (const share of [0.25, 0.5, 0.75, 1]) await touch('touchMove', share);
    await expectMovedOver(page, key, targetKey);
    await touch('touchEnd', 1);
  } finally {
    await session.detach();
  }
}

async function propertyOrder(page: Page, keys: readonly string[]): Promise<string[]> {
  const shown = await page
    .getByTestId('property-panel')
    .getByTestId('property-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-key') ?? ''));
  return shown.filter((key) => keys.includes(key));
}

async function moveWithKeyboard(
  page: Page,
  key: string,
  arrow: 'ArrowUp' | 'ArrowDown',
  passedKey: string,
): Promise<void> {
  await dragHandle(page, key).focus();
  await page.keyboard.press('Space');
  await expectMovedOver(page, key, key);
  const dragListensForKeys = () => new Promise((resolve) => setTimeout(resolve));
  await page.evaluate(dragListensForKeys);
  await page.keyboard.press(arrow);
  await expectMovedOver(page, key, passedKey);
  await page.keyboard.press('Space');
}

async function textStart(target: Locator): Promise<number> {
  await expect(target).toBeVisible();
  return target.evaluate((element) => {
    const style = getComputedStyle(element);
    const rightToLeft = style.direction === 'rtl';
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const box = element.getBoundingClientRect();
      return rightToLeft
        ? box.right - Number.parseFloat(style.paddingRight)
        : box.left + Number.parseFloat(style.paddingLeft);
    }
    const text = document.createRange();
    text.selectNodeContents(element);
    const box = text.getBoundingClientRect();
    return rightToLeft ? box.right : box.left;
  });
}

async function horizontalEdges(target: Locator): Promise<{ left: number; right: number }> {
  return target.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect();
    return { left, right };
  });
}

async function expectInsidePhone(target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  const { left, right } = await horizontalEdges(target);
  expect(left).toBeGreaterThanOrEqual(0);
  expect(right).toBeLessThanOrEqual(PHONE.width);
}

async function smallFields(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const fields = (root: Document | ShadowRoot): Element[] => [
      ...root.querySelectorAll('input, textarea, select, .composer-prosemirror, .cm-content'),
      ...[...root.querySelectorAll('*')].flatMap((element) =>
        element.shadowRoot === null ? [] : fields(element.shadowRoot),
      ),
    ];
    return fields(document)
      .filter(
        (field) =>
          !field.matches('[type="checkbox"], [type="radio"], [type="file"]') &&
          field.getClientRects().length > 0 &&
          Number.parseFloat(getComputedStyle(field).fontSize) < 16,
      )
      .map((field) => `${field.tagName} ${field.getAttribute('aria-label') ?? ''}`);
  });
}

test('a phone opens the menu of a Files row from its visible button and renames the row in place', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    { name: 'Opened page', markdown: '# Opened page\n' },
    { name: 'Other page', markdown: '# Other page\n' },
  ]);
  await withCleanup(async () => {
    await openDoc(page, 'Opened page');
    const files = await openFiles(page);
    const other = treeRow(files, 'Other page.md');
    await expect(other).toBeVisible();

    await tapRowMenuButton(page, other);
    const menu = page.getByRole('menu');
    await expectInsidePhone(menu);
    await expect(page).toHaveURL(/#\/Opened%20page\.md$/);

    await menu.getByRole('menuitem', { name: 'Rename', exact: true }).tap();
    const field = files.locator('[data-item-rename-input]');
    await expect(field).toBeFocused();
    await field.tap();
    await expect(field).toBeFocused();
    await field.fill('Renamed page.md');
    const [response] = await Promise.all([
      page.waitForResponse(isBrainMutationResponse('rename-path')),
      field.press('Enter'),
    ]);
    expect(response.ok(), await response.text()).toBe(true);
    await expect(treeRow(files, 'Renamed page.md')).toBeVisible();
    await expect(page).toHaveURL(/#\/Opened%20page\.md$/);
  }, [
    async () => {
      await page.close();
      const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, { method: 'POST' });
      expect(settled.ok, await settled.text()).toBe(true);
      rmSync(join(workerServer.contentDir, 'Renamed page.md'), { force: true });
    },
  ]);
});

test('a touch leaves the named menu button of a Files row to assistive technology', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'Opened page', markdown: '# Opened page\n' },
    { name: 'Folder/Child page', markdown: '# Child page\n' },
  ]);
  await openDoc(page, 'Opened page');
  const files = await openFiles(page);
  const folder = treeRow(files, 'Folder/');
  await folder.locator('[data-item-section="icon"]').tap();
  await expect(folder).toHaveAttribute('aria-expanded', 'true');
  await expect(files.getByRole('button', { name: 'Options', exact: true })).toHaveAttribute(
    'aria-haspopup',
    'menu',
  );
});

test('a tap on the name of a Files row still opens the page', async ({ page, api }) => {
  await api.seedDocs([
    { name: 'First page', markdown: '# First page\n' },
    { name: 'Second page', markdown: '# Second page\n' },
  ]);
  await openDoc(page, 'First page');
  const files = await openFiles(page);
  await treeRow(files, 'Second page.md').locator('[data-item-section="content"]').tap();
  await expect(page).toHaveURL(/#\/Second%20page\.md$/);
  await expect(page.getByRole('menu')).toHaveCount(0);
});

const TAB_STRIP_FADE_PX = 64;

async function expectTabInStrip(page: Page, name: string, clearance: number): Promise<void> {
  const strip = page.locator('[data-editor-tab-scroll]');
  const tab = strip.locator(`[data-editor-tab-id="${name}.md"]`);
  await expect
    .poll(async () => {
      const [shown, clip] = await Promise.all([horizontalEdges(tab), horizontalEdges(strip)]);
      return shown.left >= clip.left + clearance - 1 && shown.right <= clip.right - clearance + 1;
    })
    .toBe(true);
}

test.describe('a narrow window with a mouse', () => {
  test.use({ hasTouch: false, isMobile: false });

  test('the active tab stays on screen after a reload and after the tab strip gets narrower', async ({
    page,
    api,
    workerServer,
  }) => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((name) => `${name} long page`);
    const [, , middle, , last] = names;
    await api.seedDocs(names.map((name) => ({ name, markdown: `# ${name}\n` })));
    for (const name of names) await openDoc(page, name);
    const tabSession = await browserTabSessionStorageKey(workerServer.baseURL);
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key) ?? '', tabSession))
      .toContain(last);
    await page.reload();
    await waitForActiveProviderSynced(page);
    await expect(page.locator('[data-editor-tab-scroll] [data-editor-tab-sortable]')).toHaveCount(
      names.length,
    );
    await expectTabInStrip(page, last, 0);

    await openDoc(page, middle);
    await expectTabInStrip(page, middle, TAB_STRIP_FADE_PX);

    await openDoc(page, last);
    await expectTabInStrip(page, last, 0);
    await page.setViewportSize({ ...PHONE, width: 400 });
    await expectTabInStrip(page, last, 0);

    await openDoc(page, middle);
    for (const width of [300, 280, 260]) {
      await page.setViewportSize({ ...PHONE, width });
      await expectTabInStrip(page, middle, 0);
    }
  });
});

test('a phone shows the page actions on one row with no tab strip, and the three-dot menu holds the folded actions', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Actions page', markdown: '# Actions page\n\n## Part\n\nText.\n' }]);
  await openDoc(page, 'Actions page');
  await expect(page.locator('[data-editor-tab-scroll]')).toBeHidden();
  const toolbar = page.getByTestId('editor-toolbar');
  const more = toolbar.getByRole('button', { name: 'More actions' });
  const row = [
    page.locator('[data-sidebar="trigger"]'),
    page.getByTestId('editor-new-tab-button'),
    page.locator('[data-doc-panel-toggle]'),
    more,
  ];
  for (const control of row) await expectInsidePhone(control);
  await expectOneLine(row);
  const lefts = await Promise.all(row.map(async (control) => (await centerOf(control)).x));
  expect(lefts).toEqual(lefts.toSorted((a, b) => a - b));
  await expect(toolbar.getByRole('button', { name: 'Copy page' })).toBeHidden();
  await expect(toolbar.getByRole('button', { name: 'Markdown editor' })).toBeHidden();

  await more.tap();
  for (const name of ['Copy page', 'Add properties', 'Find and replace']) {
    await expect(page.getByRole('menuitem', { name })).toBeVisible();
  }
  await page.getByRole('menuitemcheckbox', { name: 'Markdown editor' }).tap();
  await expect(page.getByRole('textbox', { name: 'Markdown source' })).toBeVisible();
  await page.locator('[data-doc-panel-toggle]').tap();
  await expect(page.locator('#doc-panel-cover').getByText('Part')).toBeVisible();
});

test('on a phone the Copy page menu copies the relative path of the page', async ({
  page,
  api,
}) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await api.seedDocs([{ name: 'Copy path page', markdown: '# Copy path page\n' }]);
  await openDoc(page, 'Copy path page');
  await page.getByTestId('editor-toolbar').getByRole('button', { name: 'More actions' }).tap();
  await page.getByRole('menuitem', { name: 'Copy page' }).tap();
  await page.getByRole('menuitem', { name: 'Copy relative path' }).tap();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('Copy path page.md');
});

test('the plus button on a phone opens a new tab though the tab strip is hidden', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Plus page', markdown: '# Plus page\n' }]);
  await openDoc(page, 'Plus page');
  await page.getByTestId('editor-new-tab-button').tap();
  await expect(page.getByTestId('empty-editor-state')).toBeVisible();
  await expect(page.locator('[data-editor-tab-scroll]')).toBeHidden();
});

test('the Files cover on a phone starts with its back button, closes without a slide, and the brain name does not fold the file list', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Back page', markdown: '# Back page\n' }]);
  await openDoc(page, 'Back page');
  const files = await openFiles(page);
  const brainRow = files.locator('[data-sidebar-brain-row]');
  const back = brainRow.locator('[data-files-back]');
  await expectInsidePhone(back);
  const brainName = brainRow.locator('[data-sidebar-root-context]');
  expect((await horizontalEdges(back)).right).toBeLessThanOrEqual(
    (await horizontalEdges(brainName)).left,
  );
  await expect(brainRow.locator('button[aria-expanded="true"]')).toHaveCount(0);
  await brainName.tap();
  await expect(treeRow(files, 'Back page.md')).toBeVisible();

  await back.tap();
  const transitions = await page
    .locator('#app-file-sidebar')
    .evaluate((sidebar) =>
      sidebar.getAnimations().map((animation) => (animation as CSSTransition).transitionProperty),
    );
  expect(transitions).toEqual([]);
  await expect(files).toBeHidden();
  await expect(editorOf(page)).toBeVisible();
});

test('the header search on a phone is one icon', async ({ page, api }) => {
  await api.seedDocs([{ name: 'Search page', markdown: '# Search page\n' }]);
  await openDoc(page, 'Search page');
  const search = page.locator('[data-telemetry-event="ok.app_header.search.click"]');
  await expectInsidePhone(search);
  await expect(search).toHaveText('');
  await expect(search).toHaveAccessibleName(/^Search/);
});

test('find and replace stays on screen', async ({ page, api }) => {
  await api.seedDocs([{ name: 'Find page', markdown: '# Find page\n\nWord and word.\n' }]);
  await openDoc(page, 'Find page');
  await editorOf(page).tap();
  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await expectInsidePhone(bar);
  await expect(bar.getByRole('status')).toHaveText('');
  expect((await horizontalEdges(bar)).left).toBeLessThanOrEqual(8);
  expect((await horizontalEdges(bar)).right).toBeGreaterThanOrEqual(PHONE.width - 8);
  await bar.getByRole('textbox', { name: 'Find' }).fill('word');
  await expect(bar.getByRole('status')).toHaveText('1 / 2');
  await bar.getByRole('button', { name: 'Show replace' }).tap();
  await expectInsidePhone(bar);
  await expectOneLine([
    bar.getByRole('textbox', { name: 'Replace' }),
    bar.getByRole('button', { name: 'Replace current match' }),
    bar.getByRole('button', { name: 'Replace all matches' }),
  ]);
  for (const control of await bar.locator('input, button').all()) await expectInsidePhone(control);
});

test('the selection toolbar fits one row and its block menu shows every choice', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Toolbar page', markdown: 'Text to select.\n' }]);
  await openDoc(page, 'Toolbar page');
  await editorOf(page).tap();
  await page.keyboard.press('ControlOrMeta+a');
  const toolbar = page.getByTestId('bubble-menu-bar');
  await expectInsidePhone(toolbar);
  await expectOneLine(await toolbar.getByRole('button').all());
  await toolbar.getByRole('button', { name: 'Text', exact: true }).tap();
  for (const name of ['Text', 'Code Block']) {
    const item = page.getByRole('menuitem', { name, exact: true });
    await item.scrollIntoViewIfNeeded();
    expect(
      await item.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    ).toBe(true);
  }
});

test('every text field shows its text at 16px or more', async ({ page, api }) => {
  await api.seedDocs([
    {
      name: 'Fields page',
      markdown: '---\ntitle: Fields page\ntags: [one]\npriority: 1\n---\n\n# Fields page\n',
    },
  ]);
  await openDoc(page, 'Fields page');
  await expect(page.getByRole('textbox', { name: 'title value' })).toBeVisible();
  expect(await smallFields(page)).toEqual([]);

  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog').getByRole('combobox')).toBeVisible();
  expect(await smallFields(page)).toEqual([]);
  await page.keyboard.press('Escape');

  await page.getByTestId('editor-toolbar').getByRole('button', { name: 'More actions' }).tap();
  await page.getByRole('menuitemcheckbox', { name: 'Markdown editor', checked: false }).tap();
  const source = page.locator('.source-editor .cm-content');
  await expect(source).toBeVisible();
  expect(await smallFields(page)).toEqual([]);

  await source.tap();
  await page.keyboard.press('ControlOrMeta+f');
  await expect(page.locator('.cm-search').getByRole('textbox', { name: 'Find' })).toBeVisible();
  expect(await smallFields(page)).toEqual([]);
});

test('properties can be put in another order by touch and by keyboard', async ({ page, api }) => {
  await api.seedDocs([
    {
      name: 'Ordered page',
      markdown: '---\ntitle: Ordered page\nstatus: draft\n---\n\n# Ordered page\n',
    },
  ]);
  await openDoc(page, 'Ordered page');
  const order = () => propertyOrder(page, ['title', 'status']);
  await expectShown(dragHandle(page, 'status'));
  await expectInsidePhone(dragHandle(page, 'status'));
  expect(await order()).toEqual(['title', 'status']);

  await touchDrag(page, 'status', 'title');
  await expect.poll(order).toEqual(['status', 'title']);

  await moveWithKeyboard(page, 'title', 'ArrowUp', 'status');
  await expect.poll(order).toEqual(['title', 'status']);
});

async function openMoveMenu(page: Page, key: string): Promise<Locator> {
  const grip = dragHandle(page, key);
  await grip.tap();
  const menu = page.getByRole('menu', { name: `Move ${key}` });
  await expect
    .poll(async () => {
      const [shown, anchor] = await Promise.all([menu.boundingBox(), grip.boundingBox()]);
      if (shown === null || anchor === null) return 'not shown';
      const inside =
        shown.x >= 0 &&
        shown.y >= 0 &&
        shown.x + shown.width <= PHONE.width &&
        shown.y + shown.height <= PHONE.height;
      const besideGrip =
        Math.abs(shown.x - anchor.x) <= 16 &&
        (Math.abs(shown.y - (anchor.y + anchor.height)) <= 8 ||
          Math.abs(shown.y + shown.height - anchor.y) <= 8);
      return inside && besideGrip ? 'on screen beside its grip' : JSON.stringify({ shown, anchor });
    })
    .toBe('on screen beside its grip');
  return menu;
}

async function moveByTap(
  page: Page,
  key: string,
  direction: 'Move up' | 'Move down',
): Promise<void> {
  const menu = await openMoveMenu(page, key);
  await menu.getByRole('menuitem', { name: direction, exact: true }).tap();
  await expect(menu).toHaveCount(0);
}

test('a tap on a property grip moves the property up or down without a drag', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    {
      name: 'Tapped order page',
      markdown:
        '---\ntitle: Tapped order page\nstatus: draft\nowner: Alex\n---\n\n# Tapped order\n',
    },
  ]);
  await openDoc(page, 'Tapped order page');
  const order = () => propertyOrder(page, ['title', 'status', 'owner']);
  await expect.poll(order).toEqual(['title', 'status', 'owner']);

  const menu = await openMoveMenu(page, 'title');
  await expect(menu.getByRole('menuitem', { name: 'Move up', exact: true })).toBeDisabled();
  await menu.getByRole('menuitem', { name: 'Move down', exact: true }).tap();
  await expect.poll(order).toEqual(['status', 'title', 'owner']);

  await moveByTap(page, 'owner', 'Move up');
  await expect.poll(order).toEqual(['status', 'owner', 'title']);
});

const skillFoldersToRemove: string[] = [];

test.afterEach(async ({ page, workerServer }, testInfo) => {
  const folders = skillFoldersToRemove.splice(0);
  if (folders.length === 0) return;
  if (testInfo.status !== testInfo.expectedStatus && !page.isClosed()) {
    await page
      .screenshot({ timeout: 5_000 })
      .then((body) => testInfo.attach('page before cleanup', { body, contentType: 'image/png' }))
      .catch((captureErr: unknown) => {
        console.warn(
          '[phone-layout] "page before cleanup" screenshot or attachment failed:',
          captureErr instanceof Error ? captureErr.message : String(captureErr),
        );
      });
  }
  await page.close();
  const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
  });
  expect(settled.ok, await settled.text()).toBe(true);
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

test('on a skill page a tap on a property grip moves the property and name keeps its place', async ({
  page,
  api,
  workerServer,
}) => {
  await api.testReset();
  const folder = join(workerServer.contentDir, '.agents', 'skills', 'tapped-order-skill');
  skillFoldersToRemove.push(mkdirSync(folder, { recursive: true }) ?? folder);
  const skillFile = join(folder, 'SKILL.md');
  writeFileSync(
    skillFile,
    '---\ndescription: Checks a tap move.\nname: tapped-order-skill\nlicense: MIT\nowner: Alex\n---\n\n# Tapped order skill\n',
  );
  await page.goto('/#/__skills__/.agents/skills/tapped-order-skill/SKILL.md');
  const order = () => propertyOrder(page, ['description', 'license', 'owner']);
  await expect.poll(order).toEqual(['description', 'license', 'owner']);

  await moveByTap(page, 'description', 'Move down');
  await expect.poll(order).toEqual(['license', 'description', 'owner']);
  await expect
    .poll(() => readFileSync(skillFile, 'utf8'), { timeout: 15_000 })
    .toMatch(/^---\nlicense: MIT\nname: tapped-order-skill\ndescription: .*\nowner: Alex\n---/);
});

async function shownWidth(target: Locator): Promise<number> {
  return target.evaluate((element) => element.getBoundingClientRect().width);
}

test('a tap anywhere on a property row shows its Comment and Remove buttons, and its resting drag handle keeps 3:1 contrast', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'Tapped page', markdown: '---\nreviewed: true\n---\n\n# Tapped page\n' },
  ]);
  await openDoc(page, 'Tapped page');
  const handle = dragHandle(page, 'reviewed');
  await expectShown(handle);
  expect(await renderedContrast(handle.locator('svg'))).toBeGreaterThanOrEqual(
    MINIMUM_CONTRAST_RATIO.graphical,
  );

  const row = page
    .getByTestId('property-panel')
    .getByTestId('property-row')
    .filter({ has: handle });
  const comment = page.getByRole('button', { name: 'Comment on reviewed' });
  const remove = page.getByRole('button', { name: 'Remove reviewed' });
  expect(await shownWidth(comment)).toBeLessThanOrEqual(1);
  expect(await shownWidth(remove)).toBeLessThanOrEqual(1);
  const box = await row.boundingBox();
  if (box === null) throw new Error('the property row has no box');
  await page.touchscreen.tap(box.x + 1, box.y + 1);
  await expect.poll(() => shownWidth(comment)).toBeGreaterThanOrEqual(24);
  expect(await shownWidth(remove)).toBeGreaterThanOrEqual(24);
});

test('on a skill page the values line up', async ({ page, api, workerServer }) => {
  await api.testReset();
  const folder = join(workerServer.contentDir, '.agents', 'skills', 'lined-up-skill');
  const created = mkdirSync(folder, { recursive: true }) ?? folder;
  let failed = true;
  await withCleanup(async () => {
    writeFileSync(
      join(folder, 'SKILL.md'),
      '---\nname: lined-up-skill\ndescription: Checks the value column.\nlicense: MIT\nowner: Alex\n---\n\n# Lined up skill\n',
    );
    await page.goto('/#/__skills__/.agents/skills/lined-up-skill/SKILL.md');
    const panel = page.getByTestId('property-panel');
    const values = [
      panel.getByRole('textbox', { name: 'name', exact: true }),
      panel.getByText(/^Saved to/),
      panel.getByTestId('skill-cost-value'),
      panel.getByRole('textbox', { name: 'description value' }),
      panel.getByRole('textbox', { name: 'owner value' }),
    ];
    const spread = async () => {
      const starts = await Promise.all(values.map(textStart));
      return Math.max(...starts) - Math.min(...starts);
    };
    for (const direction of ['ltr', 'rtl']) {
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      await expect(page.locator('html')).toHaveAttribute('dir', direction);
      for (const width of [390, PHONE.width]) {
        await page.setViewportSize({ width, height: PHONE.height });
        await expect.poll(spread).toBeLessThanOrEqual(2);
      }
    }
    failed = false;
  }, [
    async () => {
      if (!failed) return;
      const body = await page.screenshot({ timeout: 5_000 });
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

test('an expanded diagram can be moved in every direction', async ({ page, api }) => {
  await api.seedDocs([
    { name: 'Diagram page', markdown: '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```\n' },
  ]);
  await openDoc(page, 'Diagram page');
  await page.getByTestId('mermaid-actions').getByRole('button', { name: 'Expand diagram' }).tap();
  const dialog = page.getByRole('dialog');
  const drawing = dialog.locator('.mw-svg-host svg');
  await expect(drawing).toBeVisible();
  const position = () =>
    drawing.evaluate((element) => {
      const { e, f } = new DOMMatrix(getComputedStyle(element).transform);
      return { x: e, y: f, moving: element.getAnimations().length > 0 };
    });
  const canMove = () => drawing.evaluate((element) => element.style.transform !== '');
  await expect.poll(canMove).toBe(true);
  await drawing.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
  await expect.poll(async () => (await position()).moving).toBe(false);
  for (const { name, x, y } of [
    { name: 'Pan up', x: 0, y: 1 },
    { name: 'Pan left', x: 1, y: 0 },
    { name: 'Pan down', x: 0, y: -1 },
    { name: 'Pan right', x: -1, y: 0 },
  ]) {
    const button = dialog.getByRole('button', { name, exact: true });
    await expectInsidePhone(button);
    const before = await position();
    await button.tap();
    await expect
      .poll(async () => {
        const now = await position();
        return {
          x: Math.sign(Math.round(now.x - before.x)),
          y: Math.sign(Math.round(now.y - before.y)),
          moving: now.moving,
        };
      })
      .toEqual({ x, y, moving: false });
  }
});

test('a video keeps its shape from a share link and from a player link, a page without a video keeps its height, and a resize shows at once', async ({
  page,
  api,
}) => {
  await page.route(/(youtube(-nocookie)?|vimeo)\.com/, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Video</title>' }),
  );
  await api.seedDocs([
    {
      name: 'Video page',
      markdown: [
        '<Embed src="https://www.youtube.com/watch?v=aqz-KE-bpKQ" />',
        '',
        '<Embed src="https://www.youtube.com/embed/aqz-KE-bpKQ" />',
        '',
        '<Embed src="https://vimeo.com/76979871" />',
        '',
        '<Embed src="https://player.vimeo.com/video/76979871" />',
        '',
        '<Embed src="https://vimeo.com/event/76979871/embed" />',
        '',
        '<Embed src="https://VIMEO.com:443/event/76979871/embed" />',
        '',
        '<Embed src="https://vimeo.com/event/76979871/embed/0f1e2d3c4b" />',
        '',
        '<Embed src />',
        '',
        '<Embed src="https://vimeo.com:8443/event/76979871/embed" />',
        '',
        '<Embed src="https://vimeo.com/event/76979871/chat/" />',
        '',
      ].join('\n'),
    },
  ]);
  await openDoc(page, 'Video page');
  const embeds = editorOf(page).locator('.ok-embed');
  await expect(embeds).toHaveCount(10);
  await expect(editorOf(page).getByText('Embed a URL')).toBeVisible();
  const notVideos = 'iframe[src$="/chat/"], iframe[src*=":8443/"]';
  const videos = editorOf(page).locator(`.ok-embed:has(iframe):not(:has(${notVideos}))`);
  await expect(videos).toHaveCount(7);
  const heightOf = (embed: Locator) =>
    embed.evaluate((element) => element.getBoundingClientRect().height);
  for (const video of await videos.all()) {
    await video.scrollIntoViewIfNeeded();
    await expect
      .poll(() => video.evaluate((element) => element.clientWidth / element.clientHeight))
      .toBeCloseTo(16 / 9, 1);
  }

  const remInPixels = await page.evaluate(() =>
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
  );
  const pages = editorOf(page).locator(`.ok-embed:has(${notVideos})`);
  await expect(pages).toHaveCount(2);
  for (const other of await pages.all()) {
    await other.scrollIntoViewIfNeeded();
    await expect.poll(() => heightOf(other)).toBeCloseTo(26 * remInPixels, 0);
  }

  const first = videos.first();
  await first.scrollIntoViewIfNeeded();
  const before = await heightOf(first);
  await first.hover();
  const grip = await centerOf(first.locator('.ok-resize-handle--b'));
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(grip.x, grip.y + 60, { steps: 4 });
  await expect.poll(() => heightOf(first)).toBeGreaterThan(before + 40);
  await page.mouse.up();
});

test('words in a wide table stay whole', async ({ page, api }) => {
  await api.seedDocs([
    {
      name: 'Table page',
      markdown: [
        '| Feature | Owner | Status | Finished | Description |',
        '| --- | --- | --- | --- | --- |',
        '| Search | Alex | Planned | Tomorrow | Documentation |',
        '',
      ].join('\n'),
    },
  ]);
  await openDoc(page, 'Table page');
  await expect(editorOf(page).locator('td').first()).toBeVisible();
  expect(
    await editorOf(page)
      .locator('th, td')
      .evaluateAll((cells) =>
        cells
          .filter((cell) => {
            const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode();
            if (text === null) return true;
            const range = document.createRange();
            range.selectNodeContents(text);
            return (
              new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1
            );
          })
          .map((cell) => cell.textContent),
      ),
  ).toEqual([]);
});

async function textGutters(page: Page): Promise<{ left: number; right: number }> {
  return editorOf(page).evaluate((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return {
      left: Math.round(box.left + Number.parseFloat(style.paddingLeft)),
      right: Math.round(window.innerWidth - box.right + Number.parseFloat(style.paddingRight)),
    };
  });
}

test('text fills the phone until a page has comments, and opening a comment keeps the page in place', async ({
  page,
  api,
}) => {
  const passage = 'toast the pepitas';
  await api.seedDocs([
    { name: 'Commented page', markdown: `Warm the bowl, then ${passage} until they pop.\n` },
  ]);
  await openDoc(page, 'Commented page');
  await expect(editorOf(page)).toContainText(passage);
  expect(await textGutters(page)).toEqual({ left: 16, right: 16 });

  await selectText(page, passage);
  await page.getByTestId('comment-bubble-button').tap();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .tap();
  await page.keyboard.type('Toast or roast?');
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).tap();
  const card = page.locator('[data-comment-thread-card]');
  await expect(card).toBeVisible();

  const inset = page.locator('[data-files-inset]');
  const scrolls = await inset.evaluateHandle((element) => {
    const seen: number[][] = [];
    element.addEventListener('scroll', () => seen.push([element.scrollLeft, element.scrollTop]));
    return seen;
  });
  await card.getByText('Toast or roast?').tap();
  await expect(card).not.toBeInViewport();
  await expect(editorOf(page)).toBeFocused();
  await expect(inset).toBeInViewport();
  expect(await inset.evaluate((element) => [element.scrollLeft, element.scrollTop])).toEqual([
    0, 0,
  ]);
  expect(await scrolls.jsonValue()).toEqual([]);
  await expectInsidePhone(page.locator('[data-stacked-pane-header]'));
  await expect.poll(() => textGutters(page)).toEqual({ left: 16, right: 40 });
});

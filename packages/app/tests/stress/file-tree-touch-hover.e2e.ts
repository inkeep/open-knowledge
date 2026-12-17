import type { Locator, Page } from '@playwright/test';
import { screenshotBrightness } from './_helpers/card-surface.ts';
import { expect, test } from './_helpers/fixtures.ts';
import { waitForActiveProviderSynced } from './_helpers/provider.ts';
import { switchColorThemeAndSettleFade } from './_helpers/theme-fade.ts';

test.use({ channel: 'chromium', colorScheme: 'light', deviceScaleFactor: 1 });

function treeRow(files: Locator, path: string): Locator {
  return files.getByRole('treeitem').and(files.locator(`[data-item-path="${path}"]`));
}

function background(row: Locator): Promise<string> {
  return row.evaluate((element) => getComputedStyle(element).backgroundColor);
}

async function rowFill(page: Page, row: Locator): Promise<number> {
  const clip = await row.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      x: Math.floor(bounds.left + bounds.width * 0.7),
      y: Math.floor(bounds.top + bounds.height / 2),
      width: 1,
      height: 1,
    };
  });
  const [fill] = await screenshotBrightness(page, await page.screenshot({ clip, scale: 'css' }));
  if (fill === undefined) throw new Error('Files row screenshot did not contain a pixel');
  return fill;
}

async function ordinaryRowFills(
  page: Page,
  scroll: Locator,
  pathSuffix: '.md' | '/',
  marker?: string,
) {
  const { clip, rows, scrollTop } = await scroll.evaluate(
    (element, { suffix, marker }) => {
      const bounds = element.getBoundingClientRect();
      const x = Math.floor(bounds.left + bounds.width * 0.7);
      const top = Math.ceil(bounds.top);
      const bottom = Math.floor(bounds.bottom);
      const root = element.getRootNode();
      if (!(root instanceof ShadowRoot || root instanceof Document)) {
        throw new Error('Files scroll area has no document or shadow root');
      }
      const rows: Array<{ path: string; offset: number; text: string }> = [];
      const candidates = element.querySelectorAll<HTMLElement>(
        `[role="treeitem"][aria-selected="false"][data-item-path$="${suffix}"]${marker ? `[${marker}]` : ''}:not([data-item-focused]):not([data-item-context-hover])`,
      );
      for (const row of candidates) {
        const box = row.getBoundingClientRect();
        const y = Math.floor(box.top + box.height / 2);
        const path = row.dataset.itemPath;
        const content = row.querySelector('[data-item-section="content"]');
        if (
          path &&
          content &&
          y >= top &&
          y < bottom &&
          row.contains(root.elementFromPoint(x, y))
        ) {
          rows.push({
            path,
            offset: y - top,
            text: getComputedStyle(content).color,
          });
        }
      }
      return {
        clip: { x, y: top, width: 1, height: bottom - top },
        rows,
        scrollTop: element.scrollTop,
      };
    },
    { suffix: pathSuffix, marker },
  );
  const [firstRow] = rows;
  if (firstRow === undefined) throw new Error('No unselected Files rows were visible to sample');
  const brightness = await screenshotBrightness(
    page,
    await page.screenshot({ clip, scale: 'css' }),
  );
  const fills = Object.fromEntries(rows.map(({ path, offset }) => [path, brightness[offset]]));
  expect(Object.values(fills)).not.toContain(undefined);
  return {
    scrollTop,
    fills,
    text: Object.fromEntries(rows.map(({ path, text }) => [path, text])),
    hoverTarget: { path: firstRow.path, x: clip.x, y: clip.y + firstRow.offset },
  };
}

async function sampleRowWithForcedHover(
  page: Page,
  scroll: Locator,
  resting: Awaited<ReturnType<typeof ordinaryRowFills>>,
  pathSuffix: '.md' | '/',
  marker?: string,
) {
  const { path, x, y } = resting.hoverTarget;
  const chromium = await page.context().newCDPSession(page);
  try {
    await chromium.send('DOM.enable');
    await chromium.send('CSS.enable');
    await chromium.send('DOM.getDocument', { depth: 0 });
    const { backendNodeId } = await chromium.send('DOM.getNodeForLocation', { x, y });
    const { object } = await chromium.send('DOM.resolveNode', { backendNodeId });
    if (object.objectId === undefined) throw new Error('Chromium did not resolve the sample point');
    const { result } = await chromium.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function () { return this.closest(\'[role="treeitem"]\'); }',
    });
    if (result.objectId === undefined) throw new Error('Chromium did not find the sampled row');
    const { nodeId } = await chromium.send('DOM.requestNode', { objectId: result.objectId });
    await chromium.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
    await expect(
      scroll.locator('[role="treeitem"]:hover'),
      'Chromium applies CSS hover to the sampled Files row',
    ).toHaveAttribute('data-item-path', path);
    const hovered = await ordinaryRowFills(page, scroll, pathSuffix, marker);
    expect(hovered.scrollTop).toBe(resting.scrollTop);
    return hovered;
  } finally {
    await chromium.detach();
  }
}

async function keepRowsMarked(scroll: Locator, marker: string, value: string): Promise<void> {
  await scroll.evaluate(
    (element, { marker, value }) => {
      const root = element.getRootNode();
      if (!(root instanceof ShadowRoot || root instanceof Document)) {
        throw new Error('Files scroll area has no document or shadow root');
      }
      const mark = () => {
        for (const row of root.querySelectorAll('[role="treeitem"][aria-selected="false"]')) {
          if (row.getAttribute(marker) !== value) row.setAttribute(marker, value);
        }
      };
      mark();
      new MutationObserver(mark).observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-item-path', 'aria-selected', marker],
      });
    },
    { marker, value },
  );
}

async function swipeFiles(page: Page, scroll: Locator): Promise<void> {
  const { x, y, distance } = await scroll.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      x: Math.floor(bounds.left + bounds.width * 0.6),
      y: Math.floor(bounds.top + bounds.height * 0.78),
      distance: Math.floor(bounds.height / 2),
    };
  });
  const completion = await scroll.evaluateHandle((element) => {
    const start = element.scrollTop;
    const result = { scrolled: false };
    element.addEventListener(
      'scrollend',
      () => {
        result.scrolled = element.scrollTop > start;
      },
      { once: true },
    );
    return result;
  });
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let step = 1; step <= 12; step++) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y - Math.floor((distance * step) / 12) }],
      });
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect
      .poll(() => completion.evaluate((result) => result.scrolled), {
        message: 'the touch gesture moves the Files scroll area and finishes scrolling',
      })
      .toBe(true);
  } finally {
    await completion.dispose();
    await touch.detach();
  }
  await expect(
    scroll.locator('[data-file-tree-virtualized-list]'),
    'the Files list re-enables pointer events after scrolling',
  ).toHaveCSS('pointer-events', 'auto');
}

async function openFilesCover(page: Page, documentPath: string): Promise<Locator> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('[data-sidebar="trigger"]').tap();
  const files = page.locator('[data-files-cover]');
  await expect(treeRow(files, `${documentPath}.md`)).toHaveAttribute('aria-selected', 'true');
  return files;
}

test.describe(() => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  for (const population of ['files', 'folders'] as const) {
    const title =
      population === 'files'
        ? 'touch scrolling keeps unrelated Files rows unshaded'
        : 'touch scrolling keeps unrelated folder rows unshaded';
    test(title, async ({ page, api }, testInfo) => {
      const folder = 'Archive/Notes';
      const suffix = population === 'files' ? '.md' : '/';
      const child = population === 'files' ? '' : '/Child';
      const activeDoc = `${folder}/Page-005${child}`;
      await api.seedDocs([
        { name: `${folder}/Branch/Child`, markdown: '# Child\n' },
        ...Array.from({ length: 95 }, (_, index) => ({
          name: `${folder}/Page-${String(index).padStart(3, '0')}${child}`,
          markdown: `# Page ${index}\n`,
        })),
      ]);

      const files = await openFilesCover(page, activeDoc);
      expect(
        await page.evaluate(() => ({
          hover: matchMedia('(any-hover: hover)').matches,
          touch: navigator.maxTouchPoints > 0,
        })),
      ).toEqual({ hover: false, touch: true });

      const branch = treeRow(files, `${folder}/Branch/`);
      await expect(branch).toHaveAttribute('aria-expanded', 'false');
      await branch.locator('[data-item-section="icon"]').tap();
      await expect(branch).toHaveAttribute('aria-expanded', 'true');
      const scroll = files.locator('[data-file-tree-virtualized-scroll]');
      await swipeFiles(page, scroll);

      await expect(page).toHaveURL(new RegExp(`#/${activeDoc}\\.md$`));
      const swiped = await ordinaryRowFills(page, scroll, suffix);
      await testInfo.attach('Files after the swipe', {
        body: await page.screenshot(),
        contentType: 'image/png',
      });

      await page.mouse.move(0, 0);
      await expect(scroll.locator('[role="treeitem"]:hover')).toHaveCount(0);
      const resting = await ordinaryRowFills(page, scroll, suffix);
      await expect(page).toHaveURL(new RegExp(`#/${activeDoc}\\.md$`));
      expect(resting.scrollTop).toBe(swiped.scrollTop);
      expect(Object.keys(resting.fills)).toEqual(Object.keys(swiped.fills));
      await testInfo.attach('Files at the same position with the pointer outside the list', {
        body: await page.screenshot(),
        contentType: 'image/png',
      });
      expect(
        swiped.fills,
        'a touch pan must leave ordinary Files rows at their resting shade',
      ).toEqual(resting.fills);
      const hovered = await sampleRowWithForcedHover(page, scroll, resting, suffix);
      expect(
        hovered.fills,
        'hovered ordinary Files rows on touch must keep their resting shade',
      ).toEqual(resting.fills);
    });
  }

  const markedRows = [
    { state: 'unavailable offline', marker: 'data-ok-offline-unavailable', value: '' },
    { state: 'with an upload state', marker: 'data-ok-upload-state', value: 'uploading' },
    { state: 'only on this computer', marker: 'data-ok-local-only', value: '' },
  ] as const;

  for (const { state, marker, value } of markedRows) {
    test(`touch scrolling keeps unselected rows ${state} at their resting look`, async ({
      page,
      api,
    }) => {
      const folder = 'Marked';
      const activeDoc = `${folder}/Page-005`;
      await api.seedDocs([
        { name: `${folder}/Branch/Child`, markdown: '# Child\n' },
        ...Array.from({ length: 95 }, (_, index) => ({
          name: `${folder}/Page-${String(index).padStart(3, '0')}`,
          markdown: `# Page ${index}\n`,
        })),
      ]);

      const files = await openFilesCover(page, activeDoc);
      expect(await page.evaluate(() => matchMedia('(any-hover: none)').matches)).toBe(true);
      await switchColorThemeAndSettleFade(page, 'dracula');
      const textTokens = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        return [
          style.getPropertyValue('--muted-foreground'),
          style.getPropertyValue('--sidebar-hover-muted-foreground'),
        ];
      });
      expect(
        textTokens[0],
        'the theme gives hovered muted text a colour other than resting muted text',
      ).not.toBe(textTokens[1]);
      const scroll = files.locator('[data-file-tree-virtualized-scroll]');
      await keepRowsMarked(scroll, marker, value);
      const branch = treeRow(files, `${folder}/Branch/`);
      await expect(branch).toHaveAttribute('aria-expanded', 'false');
      await branch.locator('[data-item-section="icon"]').tap();
      await expect(branch).toHaveAttribute('aria-expanded', 'true');
      await swipeFiles(page, scroll);

      await expect(page).toHaveURL(new RegExp(`#/${activeDoc}\\.md$`));
      const swiped = await ordinaryRowFills(page, scroll, '.md', marker);

      await page.mouse.move(0, 0);
      await expect(scroll.locator('[role="treeitem"]:hover')).toHaveCount(0);
      const resting = await ordinaryRowFills(page, scroll, '.md', marker);
      expect(resting.scrollTop).toBe(swiped.scrollTop);
      expect(Object.keys(resting.fills)).toEqual(Object.keys(swiped.fills));
      expect(swiped.fills, `a touch pan must leave rows ${state} at their resting shade`).toEqual(
        resting.fills,
      );
      expect(
        swiped.text,
        `a touch pan must leave rows ${state} in their resting text colour`,
      ).toEqual(resting.text);
      const hovered = await sampleRowWithForcedHover(page, scroll, resting, '.md', marker);
      expect(hovered.fills, `hovered rows ${state} on touch must keep their resting shade`).toEqual(
        resting.fills,
      );
      expect(
        hovered.text,
        `hovered rows ${state} on touch must keep their resting text colour`,
      ).toEqual(resting.text);
    });
  }

  test('touching a selected folder caret keeps its selection shading', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'Chosen/Child', markdown: '# Child\n' },
      { name: 'Other', markdown: '# Other\n' },
    ]);
    await page.goto('/#/Chosen/');
    await page.locator('[data-sidebar="trigger"]').tap();
    const files = page.locator('[data-files-cover]');
    const selected = treeRow(files, 'Chosen/');
    const other = treeRow(files, 'Other.md');
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expect(other).toHaveAttribute('aria-selected', 'false');
    expect(await page.evaluate(() => matchMedia('(any-hover: none)').matches)).toBe(true);
    const selectedFill = await rowFill(page, selected);
    expect(selectedFill).not.toBe(await rowFill(page, other));
    const expanded = await selected.getAttribute('aria-expanded');
    await selected.locator('[data-item-section="icon"]').tap();
    await expect(selected).toHaveAttribute('aria-expanded', expanded === 'true' ? 'false' : 'true');
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    expect(await rowFill(page, selected)).toBe(selectedFill);
  });

  test('touch Files preserves row menu shading', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'Selected', markdown: '# Selected\n' },
      { name: 'Menu target', markdown: '# Menu target\n' },
    ]);
    const files = await openFilesCover(page, 'Selected');
    const row = treeRow(files, 'Menu target.md');
    await expect(row).toHaveAttribute('aria-selected', 'false');
    expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(false);
    const resting = await background(row);
    await row.press('Shift+F10');

    const rename = page.getByRole('menuitem', { name: 'Rename', exact: true });
    await expect(rename).toBeVisible();
    await expect(row).toHaveAttribute('aria-selected', 'false');
    await expect.poll(() => background(row)).not.toBe(resting);

    await page.keyboard.press('Escape');
    await expect(rename).toBeHidden();
    await expect.poll(() => background(row)).toBe(resting);
  });
});

test('Files keeps mouse hover distinct from selection', async ({ page, api }) => {
  await api.seedDocs([
    { name: 'Selected', markdown: '# Selected\n' },
    { name: 'Mouse target', markdown: '# Mouse target\n' },
  ]);
  await page.goto('/#/Selected.md');
  await waitForActiveProviderSynced(page);
  const files = page.locator('[data-slot="sidebar-container"]');
  const selected = treeRow(files, 'Selected.md');
  const row = treeRow(files, 'Mouse target.md');
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await expect(row).toHaveAttribute('aria-selected', 'false');
  expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(true);
  const restingTarget = await rowFill(page, row);
  const selectedBackground = await background(selected);
  expect(selectedBackground).not.toBe(await background(row));

  await row.hover();
  expect(await rowFill(page, row)).not.toBe(restingTarget);
  await expect(row).toHaveAttribute('aria-selected', 'false');
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  expect(await background(selected)).toBe(selectedBackground);
});

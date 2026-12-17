import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  expect,
  test,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

async function getYText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const provider = window.__activeProvider;
    return provider?.document?.getText('source')?.toString() ?? '';
  });
}

function uniquePath(label: string): string {
  return `test-ux-${label}-${randomUUID().slice(0, 8)}`;
}

const hoverScrollCases = [
  {
    id: 'internal-markdown',
    chipSelector: 'span[data-link]',
    linkText: 'Internal target',
    panelKind: 'internal-link',
    markdown: (targetDoc: string) => `[Internal target](${targetDoc}.md)`,
  },
  {
    id: 'wiki',
    chipSelector: '[data-wiki-link]',
    linkText: 'Wiki target',
    panelKind: 'wiki-link',
    markdown: (targetDoc: string) => `[[${targetDoc}|Wiki target]]`,
  },
] as const;

function longDocumentWithLink(link: string): string {
  const paragraphs = Array.from(
    { length: 140 },
    (_, index) =>
      `Paragraph ${index}: ${'Open Knowledge interaction test filler text. '.repeat(18)}`,
  );
  paragraphs.splice(80, 0, link);
  return `# Long source\n\n${paragraphs.join('\n\n')}\n`;
}

const SCROLL_SETTLE_STABLE_FRAMES = 3;
const SCROLL_SETTLE_MAX_FRAMES = 180;
const WHEEL_STEP_MIN_PX = 100;
const WHEEL_STEP_MAX_PX = 1200;
const CHIP_HOVER_BOTTOM_MARGIN_PX = 40;
const SCROLL_CLAMP_TOLERANCE_PX = 2;

async function waitForScrollToSettle(scroller: Locator): Promise<number> {
  return scroller.evaluate(
    (element, { requiredStableFrames, maxFrames }) =>
      new Promise<number>((resolve, reject) => {
        let previous = element.scrollTop;
        let stableFrames = 0;
        let frames = 0;
        const sample = () => {
          const current = element.scrollTop;
          stableFrames = current === previous ? stableFrames + 1 : 0;
          previous = current;
          if (stableFrames >= requiredStableFrames) {
            resolve(current);
            return;
          }
          frames += 1;
          if (frames >= maxFrames) {
            reject(
              new Error(
                `Editor scroll did not settle within ${maxFrames} frames; last scrollTop ${current}`,
              ),
            );
            return;
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }),
    {
      requiredStableFrames: SCROLL_SETTLE_STABLE_FRAMES,
      maxFrames: SCROLL_SETTLE_MAX_FRAMES,
    },
  );
}

async function bringLinkIntoViewWithWheel(
  page: Page,
  scroller: Locator,
  chip: Locator,
): Promise<void> {
  const scrollerBox = await scroller.boundingBox();
  if (!scrollerBox) throw new Error('Editor scroll container has no bounding box');
  await page.mouse.move(scrollerBox.x + scrollerBox.width - 20, scrollerBox.y + 80);

  const readScrollTop = async (): Promise<number> =>
    scroller.evaluate((element) => element.scrollTop);

  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await chip.evaluate((element, bottomMarginPx) => {
      const scrollContainer = element.closest<HTMLElement>(
        '[data-testid="editor-scroll-container"]',
      );
      if (!scrollContainer) throw new Error('Link is outside the editor scroll container');
      const linkRect = element.getBoundingClientRect();
      const portRect = scrollContainer.getBoundingClientRect();
      return {
        delta: linkRect.top - (portRect.top + portRect.height * 0.5),
        scrollTop: scrollContainer.scrollTop,
        maxScrollTop: scrollContainer.scrollHeight - scrollContainer.clientHeight,
        visible:
          linkRect.top >= portRect.top && linkRect.bottom <= portRect.bottom - bottomMarginPx,
      };
    }, CHIP_HOVER_BOTTOM_MARGIN_PX);
    if (state.visible) {
      await waitForScrollToSettle(scroller);
      return;
    }

    const magnitude = Math.min(
      WHEEL_STEP_MAX_PX,
      Math.max(WHEEL_STEP_MIN_PX, Math.abs(state.delta)),
    );
    const step = state.delta < 0 ? -magnitude : magnitude;
    const canScrollFurther =
      step < 0
        ? state.scrollTop > SCROLL_CLAMP_TOLERANCE_PX
        : state.scrollTop < state.maxScrollTop - SCROLL_CLAMP_TOLERANCE_PX;
    if (!canScrollFurther) {
      throw new Error(
        `Editor scroll container is clamped at scrollTop ${state.scrollTop} of ${state.maxScrollTop}; cannot wheel the link into view`,
      );
    }
    await page.mouse.wheel(0, step);
    if (step < 0) {
      await expect.poll(readScrollTop).toBeLessThan(state.scrollTop);
    } else {
      await expect.poll(readScrollTop).toBeGreaterThan(state.scrollTop);
    }
  }

  throw new Error('Could not bring the link into view with wheel input');
}

async function openFreshDoc(api: ApiHelpers, page: Page, label: string): Promise<string> {
  const documentPath = uniquePath(label);
  await api.createPage(`${documentPath}.md`);
  await api.testReset(documentPath);
  await page.goto(`/#/${documentPath}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  return documentPath;
}

const sourceToggle = (page: Page) =>
  page.getByRole('button', { name: 'Markdown editor', pressed: false });
const visualToggle = (page: Page) =>
  page.getByRole('button', { name: 'Markdown editor', pressed: true });

test('source mode: real pointer click + keystrokes land in CodeMirror', async ({ page, api }) => {
  await openFreshDoc(api, page, 'source-hit-test');
  await sourceToggle(page).click();
  await page.waitForSelector('.cm-content');

  const cmContent = page.locator('.cm-content');
  const box = await cmContent.boundingBox();
  if (!box) throw new Error('.cm-content has no bounding box');
  await page.mouse.click(box.x + box.width / 2, box.y + 5);
  await expect(cmContent).toBeFocused();

  await page.keyboard.type('HITOK');
  await expect(page.locator('.cm-content')).toContainText('HITOK', { timeout: 5_000 });
});

test('visual mode: real pointer click + keystrokes land in ProseMirror', async ({ page, api }) => {
  await openFreshDoc(api, page, 'visual-hit-test');
  await expect(page.getByRole('button', { name: 'Markdown editor' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );

  const pm = page.locator('.ProseMirror:not(.composer-prosemirror)');
  const box = await pm.boundingBox();
  if (!box) throw new Error('ProseMirror has no bounding box');
  await page.mouse.click(box.x + box.width / 2, box.y + 30);
  await expect(pm).toBeFocused();

  await page.keyboard.type('HITPM');
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText('HITPM', {
    timeout: 5_000,
  });
});

test('hidden-editor wrapper does not intercept pointer events (both modes)', async ({
  page,
  api,
}) => {
  await openFreshDoc(api, page, 'hidden-wrapper-invariant');

  const hiddenInVisual = page.locator('.ok-mode-hidden').first();
  await expect(hiddenInVisual).toHaveCSS('pointer-events', 'none');
  await expect(hiddenInVisual).toHaveCSS('position', 'absolute');

  await sourceToggle(page).click();
  await page.waitForSelector('.cm-editor');
  const hiddenInSource = page.locator('.ok-mode-hidden').first();
  await expect(hiddenInSource).toHaveCSS('pointer-events', 'none');
  await expect(hiddenInSource).toHaveCSS('position', 'absolute');
});

test('table cell-handle layer does not shift document content', async ({ page, api }) => {
  const documentPath = await openFreshDoc(api, page, 'table-handle-layer');
  await api.replaceDoc(
    documentPath,
    '# Table layer\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nshort body\n',
  );
  const heading = page.locator('.ProseMirror h1');
  await expect(heading).toHaveText('Table layer');
  const before = await heading.boundingBox();
  if (!before) throw new Error('heading has no bounding box');

  await page.locator('.ProseMirror table td').first().click();
  const layer = page.locator('.ok-table-cell-handle-layer');
  await expect(layer).toBeAttached();
  await expect(page.locator('[data-testid="table-cell-handle"]:visible')).toHaveCount(2);
  const after = await heading.boundingBox();
  if (!after) throw new Error('heading has no bounding box after focus');
  expect(after.y).toBe(before.y);
});

test('WYSIWYG→Source: typing in ProseMirror appears in CodeMirror', async ({ page, api }) => {
  await openFreshDoc(api, page, 'wysiwyg-to-source');
  await page.locator('.ProseMirror:not(.composer-prosemirror)').click({ position: { x: 4, y: 4 } });
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toBeFocused();
  await page.keyboard.insertText('Hello from WYSIWYG');

  await page.waitForFunction(
    () =>
      window.__activeProvider?.document
        ?.getText('source')
        ?.toString()
        ?.includes('Hello from WYSIWYG'),
    null,
    { timeout: 10_000 },
  );

  await sourceToggle(page).click();

  const cmContent = await page.locator('.cm-content').textContent();
  expect(cmContent).toContain('Hello from WYSIWYG');
});

test('Source→WYSIWYG: typing in CodeMirror renders in ProseMirror', async ({ page, api }) => {
  await openFreshDoc(api, page, 'source-to-wysiwyg');
  await sourceToggle(page).click();
  await page.waitForSelector('.cm-content');

  await page.locator('.cm-content').click();
  await expect(page.locator('.cm-content')).toBeFocused();
  await page.keyboard.insertText('# Source Heading\n\nParagraph from source.');

  await page.waitForFunction(
    () =>
      window.__activeProvider?.document?.getText('source')?.toString()?.includes('Source Heading'),
    null,
    { timeout: 10_000 },
  );

  await visualToggle(page).click();

  await page.waitForFunction(
    () => {
      const content =
        document.querySelector('.ProseMirror:not(.composer-prosemirror)')?.textContent ?? '';
      return content.includes('Source Heading') && content.includes('Paragraph from source');
    },
    null,
    { timeout: 10_000 },
  );

  const pmContent = await page.locator('.ProseMirror:not(.composer-prosemirror)').textContent();
  expect(pmContent).toContain('Source Heading');
  expect(pmContent).toContain('Paragraph from source');
});

test('round-trip: edits in both modes survive toggle cycle', async ({ page, api }) => {
  await openFreshDoc(api, page, 'round-trip');
  await page.locator('.ProseMirror:not(.composer-prosemirror)').click({ position: { x: 4, y: 4 } });
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toBeFocused();
  await page.keyboard.insertText('WYSIWYG edit');

  await page.waitForFunction(
    () =>
      window.__activeProvider?.document?.getText('source')?.toString()?.includes('WYSIWYG edit'),
    null,
    { timeout: 10_000 },
  );

  await sourceToggle(page).click();
  await page.waitForSelector('.cm-content');
  await page.locator('.cm-content').click();
  await expect(page.locator('.cm-content')).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.insertText('\n\nSource edit');

  await page.waitForFunction(
    () => {
      const txt = window.__activeProvider?.document?.getText('source')?.toString();
      return txt?.includes('WYSIWYG edit') && txt?.includes('Source edit');
    },
    null,
    { timeout: 10_000 },
  );

  await visualToggle(page).click();

  await page.waitForFunction(
    () => {
      const content =
        document.querySelector('.ProseMirror:not(.composer-prosemirror)')?.textContent ?? '';
      return content.includes('WYSIWYG edit') && content.includes('Source edit');
    },
    null,
    { timeout: 10_000 },
  );

  const pmContent = await page.locator('.ProseMirror:not(.composer-prosemirror)').textContent();
  expect(pmContent).toContain('WYSIWYG edit');
  expect(pmContent).toContain('Source edit');
});

test('concurrent agent write: user + agent content coexist', async ({ page, api }) => {
  const documentPath = await openFreshDoc(api, page, 'concurrent-agent');
  await page.locator('.ProseMirror:not(.composer-prosemirror)').click({ position: { x: 4, y: 4 } });
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toBeFocused();
  await page.keyboard.insertText('User typing');

  await page.waitForFunction(
    () => window.__activeProvider?.document?.getText('source')?.toString()?.includes('User typing'),
    null,
    { timeout: 10_000 },
  );

  await api.appendDoc(documentPath, '## Agent Section\n\nAgent content here.');

  await page.waitForFunction(
    () =>
      window.__activeProvider?.document?.getText('source')?.toString()?.includes('Agent Section'),
    null,
    { timeout: 10_000 },
  );

  await sourceToggle(page).click();
  await page.waitForSelector('.cm-content');

  const sourceContent = await getYText(page);
  expect(sourceContent).toContain('User typing');
  expect(sourceContent).toContain('Agent Section');
  expect(sourceContent).toContain('Agent content here');
});

test('sidebar folder: row click navigates to folder overview; treeitem toggles expand/collapse', async ({
  api,
  page,
  workerServer,
}) => {
  const folderResponse = await fetch(`${workerServer.baseURL}/v1/brains/local/folders`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'sidebar-folder' }),
  });
  if (!folderResponse.ok && folderResponse.status !== 409) {
    throw new Error(`create-folder failed for sidebar-folder: ${folderResponse.status}`);
  }
  await api.createPage('sidebar-folder/nested-doc.md');

  await page.goto('/');
  const folderRow = page.getByRole('treeitem', { name: 'sidebar-folder', exact: true });
  const nestedFile = page.getByRole('treeitem', { name: 'nested-doc.md', exact: true });

  await expect(folderRow).toBeVisible();
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(nestedFile).toHaveCount(0);

  await folderRow.focus();
  await folderRow.press('ArrowRight');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(nestedFile).toBeVisible();

  await folderRow.press('ArrowLeft');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(nestedFile).toHaveCount(0);

  await folderRow.click();
  await expect(page).toHaveURL(/#\/sidebar-folder\/$/);
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(nestedFile).toBeVisible();

  await nestedFile.click();
  await expect(page).toHaveURL(/#\/sidebar-folder\/nested-doc\.md$/);

  await folderRow.focus();
  await folderRow.press('ArrowLeft');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(nestedFile).toBeVisible();

  await folderRow.click();
  await expect(page).toHaveURL(/#\/sidebar-folder\/$/);
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(nestedFile).toHaveCount(0);

  await folderRow.click();
  await expect(page).toHaveURL(/#\/sidebar-folder\/$/);
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(nestedFile).toBeVisible();
});

for (const hoverScrollCase of hoverScrollCases) {
  test(`LINK-HOVER-SCROLL-${hoverScrollCase.id}: first hover preview dismissal preserves the reading position`, async ({
    page,
    api,
  }) => {
    const sourceDoc = uniquePath(`hover-scroll-${hoverScrollCase.id}`);
    const targetDoc = uniquePath(`hover-scroll-target-${hoverScrollCase.id}`);
    await api.seedDocs([
      {
        name: sourceDoc,
        markdown: longDocumentWithLink(hoverScrollCase.markdown(targetDoc)),
      },
      { name: targetDoc, markdown: '# Target\n\nTarget body.\n' },
    ]);

    await page.goto('/');
    const sourceRow = page.getByRole('treeitem', { name: `${sourceDoc}.md`, exact: true });
    await expect(sourceRow).toBeVisible();
    await sourceRow.click();
    await waitForProvider(page);

    const editor = page
      .locator('.ProseMirror:not(.composer-prosemirror)')
      .filter({ hasText: 'Paragraph 139' });
    await expect(editor).toBeAttached();
    const scroller = page.getByTestId('editor-scroll-container').filter({ has: editor }).first();
    await expect(scroller).toBeVisible();
    await expect(sourceRow).toBeFocused();

    const chip = editor.locator(hoverScrollCase.chipSelector, {
      hasText: hoverScrollCase.linkText,
    });
    await expect(chip).toBeAttached();
    await bringLinkIntoViewWithWheel(page, scroller, chip);

    const scrollBeforeHover = await waitForScrollToSettle(scroller);
    expect(scrollBeforeHover).toBeGreaterThan(500);

    await chip.hover();
    const panel = page.locator(`[data-ok-prop-panel="${hoverScrollCase.panelKind}"]`);
    await expect(panel).toBeVisible();

    await page.mouse.move(4, 4);
    await expect(panel).toBeHidden();
    await expect(sourceRow).toBeFocused();
    const scrollAfterDismissal = await waitForScrollToSettle(scroller);

    expect(scrollAfterDismissal).toBe(scrollBeforeHover);
  });
}

test('markdown link edit dialog preserves page mode while clearing and updates the href target', async ({
  page,
  api,
}) => {
  const documentPath = uniquePath('link-edit');
  const suggestionTarget = uniquePath('link-edit-target');
  const doc = '[Beta page](beta.md)';

  await api.seedDocs([
    { name: documentPath, markdown: doc },
    { name: suggestionTarget, markdown: '# Target\n' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

  await page.waitForFunction(
    () =>
      window.__activeProvider?.document
        ?.getText('source')
        ?.toString()
        ?.includes('[Beta page](beta.md)'),
    null,
    { timeout: 10_000 },
  );

  const chip = page.locator('span[data-link]').first();
  await expect(chip).toBeVisible({ timeout: 10_000 });

  await chip.hover();
  const propPanel = page.locator('[data-ok-prop-panel="internal-link"]');
  await expect(propPanel).toBeVisible({ timeout: 5_000 });

  await propPanel.getByRole('button', { name: 'Edit' }).click();

  const pageLabel = page.locator('label').filter({ hasText: 'Page' }).first();
  const sectionLabel = page.locator('label').filter({ hasText: 'Section' }).first();
  const targetInput = page
    .locator('input[placeholder="guides/install or https://example.com"]')
    .first();
  await expect(pageLabel).toBeVisible();
  await expect(sectionLabel).toBeVisible();

  await targetInput.fill('');
  await expect(pageLabel).toBeVisible();
  await expect(sectionLabel).toBeVisible();

  await targetInput.fill(`/${suggestionTarget}`);
  const suggestion = page.getByRole('option', { name: `/${suggestionTarget}.md Page` });
  await expect(suggestion).toBeVisible();
  await suggestion.click();
  await expect(page.getByRole('dialog', { name: 'Edit markdown link' })).toBeVisible();
  await expect(targetInput).toHaveValue(`${suggestionTarget}.md`);

  await page.getByRole('button', { name: 'Save' }).click();

  await page.waitForFunction(
    (target) =>
      window.__activeProvider?.document
        ?.getText('source')
        ?.toString()
        ?.includes(`[Beta page](./${target}.md)`),
    suggestionTarget,
    { timeout: 10_000 },
  );
});

test('LINK-CLICK-ANCHOR: bare click on in-page anchor chip updates location hash to anchor', async ({
  page,
  api,
}) => {
  const documentPath = await openFreshDoc(api, page, 'link-click-anchor');
  await api.replaceDoc(
    documentPath,
    `# Top\n\n[Jump to section](#deep-section) below.\n\n## Deep Section\n\nTarget body.\n`,
  );
  await page.waitForFunction(
    (name) =>
      window.__activeProvider?.document?.getText('source')?.toString()?.includes(name) ?? false,
    'deep-section',
    { timeout: 10_000 },
  );

  const chip = page.locator('span[data-link]').first();
  await expect(chip).toBeVisible({ timeout: 10_000 });
  await chip.click();

  await page.waitForFunction(() => window.location.hash.includes('deep-section'), null, {
    timeout: 5_000,
  });

  await expect(page.locator('[data-ok-prop-panel="internal-link"]')).not.toBeVisible();
});

test('LINK-CLICK-DOC-SAME-TAB: bare click on resolved doc link routes hash to the target doc', async ({
  page,
  api,
}) => {
  const targetDoc = `beta-${randomUUID().slice(0, 8)}`;
  const sourceDoc = `src-doc-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: targetDoc, markdown: '# Beta\n\nBeta body.\n' },
    { name: sourceDoc, markdown: `# Source\n\n[Beta page](${targetDoc}.md) link.\n` },
  ]);
  await page.goto(`/#/${sourceDoc}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

  await expect(page.locator('[data-resolution-state="resolved"]').first()).toBeVisible({
    timeout: 10_000,
  });
  const chip = page.locator('span[data-link]').first();
  await chip.click();

  await page.waitForFunction((name) => window.location.hash.includes(name), targetDoc, {
    timeout: 5_000,
  });

  await expect(page.locator('[data-ok-prop-panel="internal-link"]')).not.toBeVisible();
});

test('LINK-CLICK-EXTERNAL: bare click on external link opens new tab via window.open', async ({
  page,
  api,
  context,
}) => {
  const documentPath = await openFreshDoc(api, page, 'link-click-external');
  await api.replaceDoc(documentPath, `# Doc\n\n[Example](https://example.com) link.\n`);
  await page.waitForFunction(
    () =>
      window.__activeProvider?.document?.getText('source')?.toString()?.includes('example.com') ??
      false,
    null,
    { timeout: 10_000 },
  );

  const chip = page.locator('span[data-link]').first();
  await expect(chip).toBeVisible({ timeout: 10_000 });

  await context.route(
    (url) => url.hostname === 'example.com',
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><title>example.com stub</title>',
      }),
  );

  const pagePromise = context.waitForEvent('page', { timeout: 15_000 });
  await chip.click();
  const opened = await pagePromise;
  expect(opened.url()).toContain('example.com');
  await opened.close();
});

test('LINK-CLICK-WIKI: bare click on resolved wiki-link routes hash to the target doc', async ({
  page,
  api,
}) => {
  const targetDoc = `wikitarget-${randomUUID().slice(0, 8)}`;
  const sourceDoc = `src-wiki-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: targetDoc, markdown: '# Wiki Target\n\nBody.\n' },
    { name: sourceDoc, markdown: `# Source\n\nSee [[${targetDoc}]] for details.\n` },
  ]);
  await page.goto(`/#/${sourceDoc}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

  const chip = page.locator('[data-wiki-link]').first();
  await expect(chip).toBeVisible({ timeout: 10_000 });
  await chip.hover();
  await expect(
    page.locator('[data-ok-prop-panel="wiki-link"][aria-label^="Wiki link:"]'),
  ).toBeVisible({ timeout: 10_000 });

  await chip.click();
  await page.waitForFunction((name) => window.location.hash.includes(name), targetDoc, {
    timeout: 5_000,
  });

  await expect(page.locator('[data-ok-prop-panel="wiki-link"]')).not.toBeVisible({
    timeout: 2_000,
  });
});

import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { type ApiHelpers, documentHeadingsUrl, expect, primeFullLayout, test } from './_helpers';

const sourceToggle = (page: Page) =>
  page.getByRole('button', { name: 'Markdown editor', pressed: false });

const FILLER = 'Filler paragraph to force scrollable content. '.repeat(10);

for (const mode of ['visual', 'source'] as const) {
  test(`outline section URLs support copy and history without adding tabs in ${mode} mode`, async ({
    page,
    api,
    baseURL,
  }) => {
    const documentPath = await seedDoc(api, page, baseURL ?? '');
    await primeFullLayout(page);
    if (mode === 'source') {
      await sourceToggle(page).click();
      await page.waitForSelector('.cm-content');
    }
    const outline = page.locator('#panel-outline');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const editor = page
      .locator(mode === 'source' ? '.cm-content' : '.ProseMirror:not(.composer-prosemirror)')
      .first();
    await editor.click();
    await editor.press('ControlOrMeta+Home');
    await editor.press('Shift+ArrowRight');
    const selection = await page.evaluate(() => window.getSelection()?.toString());
    expect(selection?.length).toBeGreaterThan(0);
    await expect(editor).toBeFocused();
    const url = page.url();
    const historyLength = await page.evaluate(() => history.length);
    const scrollBefore = await page
      .locator(mode === 'source' ? '.cm-scroller' : '[data-testid="editor-scroll-container"]')
      .first()
      .evaluate((el) => el.scrollTop);
    await outline.getByRole('button', { name: 'Copy link to Second Heading', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`${baseURL}/#/${documentPath}.md#second-heading`);
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selection);
    await expect(editor).toBeFocused();
    expect(
      await page
        .locator(mode === 'source' ? '.cm-scroller' : '[data-testid="editor-scroll-container"]')
        .first()
        .evaluate((el) => el.scrollTop),
    ).toBeCloseTo(scrollBefore, 0);
    const tabs = page.locator('[data-editor-pane-tabs] [data-editor-tab-sortable]');
    const tabCount = await tabs.count();
    expect(tabCount).toBeGreaterThan(0);
    await outline.getByRole('button', { name: 'Second Heading', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md#second-heading$`));
    await outline.getByRole('button', { name: 'Third Heading', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md#third-heading$`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md#second-heading$`));
    if (mode === 'source') {
      await expect(page.locator('.cm-activeLine').first()).toContainText('## Second Heading');
    }
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md#third-heading$`));
    await expect(tabs).toHaveCount(tabCount);
  });
}

test('hovering a heading shows a # that copies its section URL and stays out of the text', async ({
  page,
  api,
  baseURL,
}) => {
  const documentPath = await seedDoc(api, page, baseURL ?? '');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const source = () =>
    page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
  const heading = page.locator('.ProseMirror:not(.composer-prosemirror) h2#second-heading');
  const link = heading.locator('.ok-heading-link');
  await heading.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  expect(await link.evaluate((element) => getComputedStyle(element, '::before').content)).toBe(
    '"#"',
  );
  await expect(heading).toHaveText('Second Heading');
  await expect(link).toHaveCSS('opacity', '0');

  await heading.hover();
  await expect(link).toHaveCSS('opacity', '1');
  const url = page.url();
  await link.click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(`${baseURL}/#/${documentPath}.md#second-heading`);
  expect(page.url()).toBe(url);
  expect(await source()).toContain('\n## Second Heading\n');

  const textEnd = await heading.evaluate((element) => {
    const text = element.firstChild;
    if (!(text instanceof Text)) throw new Error('heading does not start with text');
    const range = document.createRange();
    range.setStart(text, text.length - 1);
    range.setEnd(text, text.length);
    const box = range.getBoundingClientRect();
    return { x: box.right - 1, y: box.top + box.height / 2 };
  });
  await page.mouse.click(textEnd.x, textEnd.y);
  await page.keyboard.type(' Edited');
  await expect.poll(source).toContain('\n## Second Heading Edited\n');
  await expect(page.locator('h2#second-heading-edited .ok-heading-link')).toHaveCount(1);
});

test.describe('on a device without hover', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('the heading # takes no space and no taps', async ({ page, api, baseURL }) => {
    await seedDoc(api, page, baseURL ?? '');
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror) h2#second-heading .ok-heading-link'),
    ).toHaveCSS('display', 'none');
  });
});

test('a copied section URL opens at its heading with persisted source mode', async ({
  page,
  api,
}) => {
  const documentPath = `outline-cold-source-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC }]);
  await page.addInitScript(() => localStorage.setItem('ok-editor-mode-v1', 'source'));
  await page.goto(`/#/${documentPath}.md#second-heading`);
  await expect(page.locator('.cm-content').first()).toBeVisible();
  await expect(page.locator('.cm-activeLine').first()).toContainText('## Second Heading');
});

const DOC = [
  '---',
  'title: Outline Navigation Test',
  '---',
  '',
  '# First Heading',
  '',
  FILLER,
  FILLER,
  FILLER,
  FILLER,
  FILLER,
  '',
  '## Second Heading',
  '',
  FILLER,
  FILLER,
  FILLER,
  FILLER,
  FILLER,
  '',
  '### Third Heading',
  '',
  FILLER,
  FILLER,
].join('\n');

async function seedDoc(api: ApiHelpers, page: Page, baseURL: string): Promise<string> {
  const documentPath = `outline-${randomUUID().slice(0, 8)}`;
  await api.createPage(`${documentPath}.md`);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('ok-acp-follow-file-v1', '0');
    } catch {}
  });
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced), null, {
    timeout: 15_000,
  });
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

  await api.replaceDoc(documentPath, DOC);
  const documentId = await api.documentId(`${documentPath}.md`);

  await expect
    .poll(
      async () => {
        const r = await fetch(documentHeadingsUrl(documentId, baseURL), {
          headers: { 'openknowledge-connection-type': 'browser' },
        });
        if (!r.ok) return 0;
        const d = (await r.json()) as { items?: unknown[] };
        return d.items?.length ?? 0;
      },
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toBe(3);

  await page.waitForFunction(
    () =>
      document.querySelectorAll('.ProseMirror h1, .ProseMirror h2, .ProseMirror h3').length === 3,
    null,
    { timeout: 10_000 },
  );

  return documentPath;
}

test('outline click scrolls to the matching heading in WYSIWYG mode', async ({
  page,
  api,
  baseURL,
}) => {
  await seedDoc(api, page, baseURL ?? '');
  await primeFullLayout(page);

  const outlinePanel = page.locator('#panel-outline');
  await expect(
    outlinePanel.getByRole('button', { name: 'Third Heading', exact: true }),
  ).toBeVisible();

  const scroller = page.locator('[data-testid="editor-scroll-container"]').first();
  const scrollBefore = await scroller.evaluate((el) => el.scrollTop);
  expect(scrollBefore).toBeLessThan(50);

  await outlinePanel.getByRole('button', { name: 'Third Heading', exact: true }).click();

  await expect
    .poll(
      async () =>
        page
          .locator('.ProseMirror h3')
          .first()
          .evaluate((el) => Math.round(el.getBoundingClientRect().top)),
      { timeout: 5_000, intervals: [100, 200, 400] },
    )
    .toBeLessThan(250);

  const scrollAfter = await scroller.evaluate((el) => el.scrollTop);
  expect(scrollAfter).toBeGreaterThan(scrollBefore + 100);
});

test('browser-style anchor hash opens the doc and scrolls to the matching WYSIWYG heading', async ({
  page,
  api,
}) => {
  const documentPath = `anchor-hash-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC }]);

  await page.goto(`/#/${documentPath}.md#third-heading`);
  await page.waitForFunction(
    (expectedPath) =>
      window.__activeProvider?.configuration.name === expectedPath &&
      Boolean(window.__activeProvider?.isSynced),
    `${documentPath}.md`,
    { timeout: 15_000 },
  );
  await page.waitForSelector('.ProseMirror h3');

  await expect
    .poll(
      async () =>
        page
          .locator('.ProseMirror h3')
          .first()
          .evaluate((el) => Math.round(el.getBoundingClientRect().top)),
      { timeout: 5_000, intervals: [100, 200, 400] },
    )
    .toBeLessThan(250);
});

test('choosing the same document heading again scrolls back to it', async ({ page, api }) => {
  const documentPath = `repeat-heading-${randomUUID().slice(0, 8)}`;
  const markdown = [
    '# Navigation',
    '',
    '[Go to destination](#destination)',
    '',
    ...Array.from({ length: 24 }, () => FILLER),
    '## Destination',
    '',
    'Destination body.',
    '',
    ...Array.from({ length: 8 }, () => FILLER),
  ].join('\n');
  await api.seedDocs([{ name: documentPath, markdown }]);
  await page.setViewportSize({ width: 767, height: 700 });
  await page.goto(`/#/${documentPath}.md`);

  const destination = page.locator('.ProseMirror h2', { hasText: 'Destination' });
  const scroller = page.locator('[data-testid="editor-scroll-container"]').first();
  const link = page.getByRole('link', { name: 'Link: #destination' });
  await expect(link).toBeVisible();
  await link.click();
  await expect
    .poll(() => destination.evaluate((element) => element.getBoundingClientRect().top))
    .toBeLessThan(250);

  await scroller.dispatchEvent('wheel', { deltaY: -500 });
  await scroller.evaluate((element) => {
    element.scrollTo({ top: 0, behavior: 'instant' });
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(10);
  await expect
    .poll(() => destination.evaluate((element) => element.getBoundingClientRect().top))
    .toBeGreaterThan(500);
  await link.click();
  await expect
    .poll(() => destination.evaluate((element) => element.getBoundingClientRect().top))
    .toBeLessThan(250);
  await expect(page.getByTestId('header-pane-button-editor')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('outline click in source mode puts cursor on the heading line, skipping frontmatter', async ({
  page,
  api,
  baseURL,
}) => {
  await seedDoc(api, page, baseURL ?? '');

  await sourceToggle(page).click();
  await page.waitForSelector('.cm-content');

  const outlinePanel = page.locator('#panel-outline');
  await outlinePanel.getByRole('button', { name: 'Second Heading', exact: true }).click();

  const activeLineText = await page
    .locator('.cm-activeLine')
    .first()
    .evaluate((el) => el.textContent ?? '');
  expect(activeLineText).toContain('## Second Heading');
});

const DOC_WITH_FENCED_HASH_COMMENT = [
  '---',
  'title: Outline With Fenced Code',
  '---',
  '',
  '# First Heading',
  '',
  FILLER,
  FILLER,
  FILLER,
  '',
  '## Section With Config',
  '',
  '```yaml',
  '# config.yaml',
  'name: example',
  '```',
  '',
  FILLER,
  FILLER,
  FILLER,
  '',
  '## Target Section',
  '',
  FILLER,
  FILLER,
].join('\n');

async function seedFencedDoc(api: ApiHelpers, page: Page, baseURL: string): Promise<string> {
  const documentPath = `outline-fence-${randomUUID().slice(0, 8)}`;
  await api.createPage(`${documentPath}.md`);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('ok-acp-follow-file-v1', '0');
    } catch {}
  });
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced), null, {
    timeout: 15_000,
  });
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

  await api.replaceDoc(documentPath, DOC_WITH_FENCED_HASH_COMMENT);
  const documentId = await api.documentId(`${documentPath}.md`);

  await expect
    .poll(
      async () => {
        const r = await fetch(documentHeadingsUrl(documentId, baseURL), {
          headers: { 'openknowledge-connection-type': 'browser' },
        });
        if (!r.ok) return 0;
        const d = (await r.json()) as { items?: unknown[] };
        return d.items?.length ?? 0;
      },
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toBe(3);

  await page.waitForFunction(
    () => document.querySelectorAll('.ProseMirror h1, .ProseMirror h2').length === 3,
    null,
    { timeout: 10_000 },
  );

  return documentPath;
}

test('outline click lands on the correct heading when `#` appears inside a code fence', async ({
  page,
  api,
  baseURL,
}) => {
  await seedFencedDoc(api, page, baseURL ?? '');
  await primeFullLayout(page);

  const outlinePanel = page.locator('#panel-outline');
  await expect(
    outlinePanel.getByRole('button', { name: 'Target Section', exact: true }),
  ).toBeVisible();
  await outlinePanel.getByRole('button', { name: 'Target Section', exact: true }).click();

  await expect
    .poll(
      async () =>
        page
          .locator('.ProseMirror h2', { hasText: 'Target Section' })
          .evaluate((el) => Math.round(el.getBoundingClientRect().top)),
      { timeout: 5_000, intervals: [100, 200, 400] },
    )
    .toBeLessThan(250);
});

test('source-mode outline click lands on the correct line when `#` appears inside a code fence', async ({
  page,
  api,
  baseURL,
}) => {
  await seedFencedDoc(api, page, baseURL ?? '');

  await sourceToggle(page).click();
  await page.waitForSelector('.cm-content');

  const outlinePanel = page.locator('#panel-outline');
  await outlinePanel.getByRole('button', { name: 'Target Section', exact: true }).click();

  const activeLineText = await page
    .locator('.cm-activeLine')
    .first()
    .evaluate((el) => el.textContent ?? '');
  expect(activeLineText).toContain('## Target Section');
});

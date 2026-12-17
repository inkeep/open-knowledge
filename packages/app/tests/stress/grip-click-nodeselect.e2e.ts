import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test, waitForImageDecoded } from './_helpers';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '_fixtures');

const ownedContentFiles: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFiles.splice(0)) rmSync(path, { force: true });
});

interface ApiSeed {
  seedDocs: (docs: Array<{ name: string; markdown: string }>) => Promise<void>;
}

async function setupDoc(
  page: Page,
  api: ApiSeed,
  markdown: string,
  writeAsset?: () => void,
): Promise<string> {
  const documentPath = `grip-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown }]);
  writeAsset?.();
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await page.waitForFunction(() => Boolean(window.__activeEditor), null, { timeout: 5_000 });
  return documentPath;
}

async function hoverBlockAndGetGripBox(
  page: Page,
  selector: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const target = page.locator(selector).first();
  await target.waitFor({ state: 'visible', timeout: 5_000 });
  const box = await target.boundingBox();
  if (!box) throw new Error(`no boundingBox for ${selector}`);

  const hoverY = box.y + box.height / 2;
  const viewport = page.viewportSize();
  if (viewport && hoverY >= viewport.height) {
    throw new Error(
      `hover point for ${selector} is off-screen (y=${hoverY}, viewport height ${viewport.height}) — the block renders taller than the window, so mouse.move never reaches it`,
    );
  }
  await page.mouse.move(box.x + box.width / 2, hoverY);

  const grip = page.locator('.ok-drag-grip');
  await expect(grip).toBeVisible({ timeout: 5_000 });

  const gripBox = await grip.boundingBox();
  if (!gripBox) throw new Error('no boundingBox for .ok-drag-grip');
  return gripBox;
}

async function selectionType(page: Page): Promise<string> {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    return editor.state.selection.constructor.name;
  });
}

async function selectionFrom(page: Page): Promise<number> {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    return editor.state.selection.from;
  });
}

async function firstNodePos(
  page: Page,
  match: { type: 'pmType'; name: string } | { type: 'jsxComponent'; componentName: string },
): Promise<number> {
  return page.evaluate((m) => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    let pos = -1;
    editor.state.doc.descendants((node, p) => {
      if (pos !== -1) return false;
      if (m.type === 'pmType') {
        if (node.type.name === m.name) {
          pos = p;
          return false;
        }
      } else {
        if (
          node.type.name === 'jsxComponent' &&
          (node.attrs.componentName as string) === m.componentName
        ) {
          pos = p;
          return false;
        }
      }
      return true;
    });
    if (pos === -1) throw new Error(`node ${JSON.stringify(m)} not found`);
    return pos;
  }, match);
}

async function resetSelectionToDocStart(page: Page): Promise<void> {
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    editor.chain().focus().setTextSelection(0).run();
  });
}

test('AC22: grip click NodeSelects a paragraph', async ({ page, api }) => {
  await setupDoc(page, api, 'paragraph one\n\nparagraph two\n');
  await resetSelectionToDocStart(page);

  const gripBox = await hoverBlockAndGetGripBox(page, '.ProseMirror > p:nth-child(1)');
  await page.mouse.click(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);

  const expectedPos = await firstNodePos(page, { type: 'pmType', name: 'paragraph' });
  await expect.poll(() => selectionType(page), { timeout: 2_000 }).toBe('NodeSelection');
  expect(await selectionFrom(page)).toBe(expectedPos);
});

test('AC22: grip click NodeSelects a heading', async ({ page, api }) => {
  await setupDoc(page, api, '# heading one\n\nfollowing paragraph\n');
  await resetSelectionToDocStart(page);

  const gripBox = await hoverBlockAndGetGripBox(page, '.ProseMirror h1');
  await page.mouse.click(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);

  const expectedPos = await firstNodePos(page, { type: 'pmType', name: 'heading' });
  await expect.poll(() => selectionType(page), { timeout: 2_000 }).toBe('NodeSelection');
  expect(await selectionFrom(page)).toBe(expectedPos);
});

test('AC22: grip click NodeSelects a Callout (composite)', async ({ page, api }) => {
  await setupDoc(page, api, '<Callout type="note">\n\nbody\n\n</Callout>\n\nafter\n');
  await resetSelectionToDocStart(page);

  const gripBox = await hoverBlockAndGetGripBox(
    page,
    '.jsx-component-wrapper[data-component-type="callout"]',
  );
  await page.mouse.click(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);

  const expectedPos = await firstNodePos(page, { type: 'jsxComponent', componentName: 'Callout' });
  await expect.poll(() => selectionType(page), { timeout: 2_000 }).toBe('NodeSelection');
  expect(await selectionFrom(page)).toBe(expectedPos);

  const wrapper = page.locator('.jsx-component-wrapper[data-component-type="callout"]').first();
  await expect(wrapper).toHaveAttribute('data-selected', 'true');
});

test('AC22: grip click NodeSelects an Accordion (composite)', async ({ page, api }) => {
  await setupDoc(page, api, '<Accordion title="X">\n\nbody\n\n</Accordion>\n\nafter\n');
  await resetSelectionToDocStart(page);

  const gripBox = await hoverBlockAndGetGripBox(
    page,
    '.jsx-component-wrapper[data-component-type="accordion"]',
  );
  await page.mouse.click(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);

  const expectedPos = await firstNodePos(page, {
    type: 'jsxComponent',
    componentName: 'Accordion',
  });
  await expect.poll(() => selectionType(page), { timeout: 2_000 }).toBe('NodeSelection');
  expect(await selectionFrom(page)).toBe(expectedPos);

  const wrapper = page.locator('.jsx-component-wrapper[data-component-type="accordion"]').first();
  await expect(wrapper).toHaveAttribute('data-selected', 'true');
});

test('AC22: grip click NodeSelects an img (self-closing leaf)', async ({
  page,
  api,
  workerServer,
}) => {
  const name = `grip-image-${randomUUID().slice(0, 8)}.png`;
  ownedContentFiles.push(join(workerServer.contentDir, name));
  await setupDoc(
    page,
    api,
    `<img src="/${name}" alt="test image" width="200" height="200" />\n\nafter\n`,
    () => {
      writeFileSync(
        join(workerServer.contentDir, name),
        readFileSync(join(FIXTURES_DIR, 'real-shot.png')),
      );
    },
  );
  const image = page.getByRole('img', { name: 'test image', exact: true });
  await expect(image).toBeVisible();
  await waitForImageDecoded(image);
  await resetSelectionToDocStart(page);

  const gripBox = await hoverBlockAndGetGripBox(
    page,
    '.jsx-component-wrapper[data-component-type="img"]',
  );
  await page.mouse.click(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);

  const expectedPos = await firstNodePos(page, { type: 'jsxComponent', componentName: 'img' });
  await expect.poll(() => selectionType(page), { timeout: 2_000 }).toBe('NodeSelection');
  expect(await selectionFrom(page)).toBe(expectedPos);

  const wrapper = page.locator('.jsx-component-wrapper[data-component-type="img"]').first();
  await expect(wrapper).toHaveAttribute('data-selected', 'true');
});

test('AC23: grip drag still moves block (drag past dragstart threshold)', async ({ page, api }) => {
  await setupDoc(page, api, 'first paragraph\n\nsecond paragraph\n\nthird paragraph\n');
  await resetSelectionToDocStart(page);

  expect(await page.evaluate(() => window.__activeEditor?.state.selection.empty)).toBe(true);
  await expect(page.getByTestId('bubble-menu-bar')).toBeHidden();

  const orderBefore = await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) return [];
    const out: string[] = [];
    editor.state.doc.forEach((node) => {
      out.push(node.textContent);
    });
    return out;
  });
  expect(orderBefore).toEqual(['first paragraph', 'second paragraph', 'third paragraph']);

  const firstP = page.locator('.ProseMirror:not(.composer-prosemirror) > p').nth(0);
  const firstBox = await firstP.boundingBox();
  if (!firstBox) throw new Error('first paragraph not measurable');
  await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);

  const grip = page.locator('.ok-drag-grip');
  await expect(grip).toBeVisible({ timeout: 5_000 });
  const gripBox = await grip.boundingBox();
  if (!gripBox) throw new Error('grip not measurable');

  const thirdP = page.locator('.ProseMirror:not(.composer-prosemirror) > p').nth(2);
  const thirdBox = await thirdP.boundingBox();
  if (!thirdBox) throw new Error('third paragraph not measurable');

  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(thirdBox.x + thirdBox.width / 2, thirdBox.y + thirdBox.height + 4, {
    steps: 20,
  });
  await expect
    .poll(() => page.evaluate(() => Boolean(window.__activeEditor?.view.dragging)))
    .toBe(true);
  await expect(page.getByTestId('bubble-menu-bar')).toBeHidden();
  await page.mouse.up();

  await expect
    .poll(
      async () => {
        return page.evaluate(() => {
          const editor = window.__activeEditor;
          if (!editor) return [];
          const out: string[] = [];
          editor.state.doc.forEach((node) => {
            out.push(node.textContent);
          });
          return out;
        });
      },
      { timeout: 5_000 },
    )
    .toEqual(['second paragraph', 'third paragraph', 'first paragraph']);
  await expect
    .poll(() => page.evaluate(() => window.__activeEditor?.view.dragging === null))
    .toBe(true);
  expect(await selectionType(page)).toBe('NodeSelection');
  await expect(page.getByTestId('bubble-menu-bar')).toBeVisible();
});

test('AC29: sub-threshold pointer movement still fires click → NodeSelect (no threshold)', async ({
  page,
  api,
}) => {
  await setupDoc(page, api, 'paragraph one\n\nparagraph two\n');
  await resetSelectionToDocStart(page);

  const firstP = page.locator('.ProseMirror:not(.composer-prosemirror) > p').nth(0);
  const firstBox = await firstP.boundingBox();
  if (!firstBox) throw new Error('first paragraph not measurable');
  await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);

  const grip = page.locator('.ok-drag-grip');
  await expect(grip).toBeVisible({ timeout: 5_000 });
  const gripBox = await grip.boundingBox();
  if (!gripBox) throw new Error('grip not measurable');
  const startX = gripBox.x + gripBox.width / 2;
  const startY = gripBox.y + gripBox.height / 2;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 2, startY + 2);
  await page.mouse.up();

  const expectedPos = await firstNodePos(page, { type: 'pmType', name: 'paragraph' });
  await expect.poll(() => selectionType(page), { timeout: 2_000 }).toBe('NodeSelection');
  expect(await selectionFrom(page)).toBe(expectedPos);
});

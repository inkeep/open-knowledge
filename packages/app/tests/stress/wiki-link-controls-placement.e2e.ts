import { randomUUID } from 'node:crypto';
import type { Locator } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

test.use({ viewport: { width: 1920, height: 1053 } });

async function textIsExposed(label: Locator) {
  return label.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width && rect.height);
    return (
      rects.length > 0 &&
      rects.every((rect) => {
        const y = rect.top + rect.height / 2;
        for (let x = Math.ceil(rect.left); x < rect.right; x++) {
          if (!element.contains(document.elementFromPoint(x, y))) return false;
        }
        return true;
      })
    );
  });
}

test('Link controls leave surrounding text readable in a wide editor', async ({ page, api }) => {
  const name = `link-placement-${randomUUID()}`;
  const previous = 'Deep reference: Architecture and data flow';
  await api.seedDocs([
    {
      name,
      markdown: [
        '# Planning',
        '',
        'Links for the next meeting:',
        '',
        `- ${previous}`,
        '- Old link that should be broken: [[Roadmap 2024]]',
        '',
        '| Area | Owner | Status |',
        '| --- | --- | --- |',
        '| Search | Team | Ready |',
      ].join('\n'),
    },
  ]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror):visible');
  const labels = [previous, 'Area', 'Owner', 'Status'];
  async function coveredLabels() {
    const exposed = await Promise.all(
      labels.map((label) => textIsExposed(editor.getByText(label, { exact: true }))),
    );
    return labels.filter((_, index) => !exposed[index]);
  }

  await expect.poll(coveredLabels).toEqual([]);
  await editor.getByRole('button', { name: 'Wiki link: Roadmap 2024' }).click();
  const create = page.getByRole('button', { name: 'Create page', exact: true });
  const toolbar = page.getByTestId('bubble-menu-bar');
  const bold = toolbar.getByRole('button', { name: 'bold', exact: true });
  await expect(create).toBeVisible();
  await expect(bold).toBeVisible();
  await expect(create).toBeInViewport();
  await expect(bold).toBeInViewport();
  let previousBox = '';
  await expect
    .poll(async () => {
      const box = JSON.stringify(await toolbar.boundingBox());
      const settled = box !== 'null' && box === previousBox;
      previousBox = box;
      return settled;
    })
    .toBe(true);
  await expect.poll(coveredLabels).toEqual([]);
});

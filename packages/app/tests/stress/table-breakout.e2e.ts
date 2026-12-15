import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { type ApiHelpers, expect, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.tiptap-editor .ProseMirror';
const WRAPPER = `${EDITOR} > .tableWrapper`;
const MARKDOWN = `# Table breakout

Normal prose stays in its reading column.

| Initiative | Purpose | Owner | Status | Evidence | Next step |
| --- | --- | --- | --- | --- | --- |
| Alpha | Make project knowledge easy to find | Research team | Ready for review | Search results connect related documents | Review the onboarding guide |
| Beta | Keep collaborators aligned on decisions | Product team | In progress | Shared notes preserve the decision context | Gather feedback from the team |

Trailing prose stays in its reading column.

> | Nested | Table |
> | --- | --- |
> | Stays | Contained |
`;

async function openTable(page: Page, api: ApiHelpers, markdown = MARKDOWN): Promise<string> {
  const name = `table-breakout-${randomUUID()}`;
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(WRAPPER).first()).toBeVisible();
  await expect(page.locator(`${EDITOR} .ok-agent-insert-flash`)).toHaveCount(0);
  return name;
}

async function geometry(page: Page) {
  return page
    .locator(WRAPPER)
    .first()
    .evaluate((wrapper) => {
      const pm = wrapper.parentElement as HTMLElement;
      const pane = pm.closest('.tiptap-editor') as HTMLElement;
      const paragraph = pm.querySelector(':scope > p') as HTMLElement;
      const rect = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, center: (r.left + r.right) / 2 };
      };
      const style = getComputedStyle(pm);
      const prose = rect(paragraph);
      const contentLeft = pm.getBoundingClientRect().left + Number.parseFloat(style.paddingLeft);
      const contentRight = pm.getBoundingClientRect().right - Number.parseFloat(style.paddingRight);
      const scroll = pm.closest('[data-testid="editor-scroll-container"]') as HTMLElement;
      const controls = (pm.parentElement as HTMLElement).querySelectorAll(
        ':scope > .ok-table-insert-controls > .ok-table-insert-bar',
      );
      return {
        table: rect(wrapper),
        pane: rect(pane),
        controls: Array.from(controls, rect),
        prose,
        contentLeft,
        contentRight,
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        paneOverflow: scroll.scrollWidth - scroll.clientWidth,
      };
    });
}

test('compact tables size their columns by content', async ({ page, api }, testInfo) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  await openTable(
    page,
    api,
    '# Compact\n\nNormal prose.\n\n| Key | Description |\n| --- | --- |\n| A | A longer description that should receive more space than its short key. |\n',
  );
  const initial = await geometry(page);
  expect(initial.table.width).toBeLessThan(initial.prose.width);
  expect(Math.abs(initial.table.left - initial.prose.left)).toBeLessThan(1);
  const widths = await page
    .locator(`${WRAPPER} th`)
    .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
  expect(widths[1]).toBeGreaterThan(widths[0] * 2);
  await page.screenshot({ path: testInfo.outputPath('compact.png') });
});

test('tiny tables stay compact and manual column widths apply', async ({ page, api }, testInfo) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  await openTable(page, api, '# Tiny\n\nNormal prose.\n\n| K | V |\n| --- | --- |\n| A | B |\n');
  expect((await geometry(page)).table.width).toBeLessThan(250);
  await page.screenshot({ path: testInfo.outputPath('tiny.png') });
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('Editor missing');
    const tr = editor.state.tr;
    let resized = false;
    editor.state.doc.descendants((node, pos) => {
      if (!resized && node.type.spec.tableRole === 'header_cell') {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, colwidth: [280] });
        resized = true;
        return false;
      }
    });
    editor.view.dispatch(tr);
  });
  await expect.poll(async () => (await geometry(page)).table.width).toBeGreaterThan(350);
  await widenColumns(page, 280);
  await expect.poll(async () => (await geometry(page)).table.width).toBeGreaterThan(550);
});

test('many numeric columns and long URLs wrap or scroll only inside the table', async ({
  page,
  api,
}) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  const header = Array.from({ length: 20 }, (_, index) => `N${index}`).join(' | ');
  const separator = Array.from({ length: 20 }, () => '---').join(' | ');
  const values = Array.from({ length: 20 }, (_, index) =>
    index === 1 ? `https://example.com/${'long-path-'.repeat(40)}` : String(index * 123),
  ).join(' | ');
  await openTable(
    page,
    api,
    `# Numeric comparison\n\nNormal prose.\n\n| ${header} |\n| ${separator} |\n| ${values} |\n`,
  );
  await expectPaneBounds(page);
  await expect
    .poll(() =>
      page.locator(WRAPPER).evaluate((wrapper) => wrapper.scrollWidth - wrapper.clientWidth),
    )
    .toBeGreaterThan(100);
});

test('right-to-left chrome keeps tables bounded', async ({ page, api }) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  await openTable(page, api, MARKDOWN.split('\n>')[0]);
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  await expectPaneBounds(page);
  await widenColumns(page);
  const scrolled = await page.locator(WRAPPER).evaluate((wrapper) => {
    wrapper.scrollLeft = -120;
    return { offset: wrapper.scrollLeft, direction: getComputedStyle(wrapper).direction };
  });
  expect(scrolled.direction).toBe('rtl');
  expect(scrolled.offset).toBe(-120);
  await expectPaneBounds(page);
});

async function widenColumns(page: Page, width = 320): Promise<void> {
  await page.evaluate((columnWidth) => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('Active editor missing');
    const tr = editor.state.tr;
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name !== 'table') return;
      node.descendants((cell, offset) => {
        if (cell.type.name === 'tableCell' || cell.type.name === 'tableHeader') {
          tr.setNodeMarkup(pos + 1 + offset, undefined, { ...cell.attrs, colwidth: [columnWidth] });
        }
      });
    });
    editor.view.dispatch(tr);
  }, width);
}

function paneBoundViolations(g: Awaited<ReturnType<typeof geometry>>): string[] {
  return [
    g.table.left >= g.pane.left ? null : `table.left ${g.table.left} < pane.left ${g.pane.left}`,
    g.table.right <= g.pane.right
      ? null
      : `table.right ${g.table.right} > pane.right ${g.pane.right}`,
    Math.abs(g.table.center - g.prose.center) < 1
      ? null
      : `table.center ${g.table.center} != prose.center ${g.prose.center}`,
    Math.abs(g.prose.left - g.contentLeft) < 1
      ? null
      : `prose.left ${g.prose.left} != contentLeft ${g.contentLeft}`,
    Math.abs(g.prose.right - g.contentRight) < 1
      ? null
      : `prose.right ${g.prose.right} != contentRight ${g.contentRight}`,
    g.pageOverflow <= 1 ? null : `pageOverflow ${g.pageOverflow} > 1`,
    g.paneOverflow <= 1 ? null : `paneOverflow ${g.paneOverflow} > 1`,
    g.controls.length > 0 ? null : 'table insert controls missing',
    ...g.controls.map((control) =>
      control.left >= g.pane.left - 0.5 && control.right <= g.pane.right + 0.5
        ? null
        : `control ${control.left}..${control.right} outside pane ${g.pane.left}..${g.pane.right}`,
    ),
  ].filter((violation): violation is string => violation !== null);
}

async function expectPaneBounds(page: Page): Promise<void> {
  await expect.poll(async () => paneBoundViolations(await geometry(page))).toEqual([]);
}

test('tables escape both prose margins, stay pane-scoped and keep editing controls', async ({
  page,
  api,
}, testInfo) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  await openTable(page, api);
  const desktop = await geometry(page);
  expect(desktop.prose.width).toBeCloseTo(Math.min(1024, desktop.pane.width - 128), 0);
  expect(desktop.table.left).toBeLessThan(desktop.prose.left - 100);
  expect(desktop.table.right).toBeGreaterThan(desktop.prose.right + 100);
  await expectPaneBounds(page);
  const nested = await page.locator(`${EDITOR} blockquote .tableWrapper`).evaluate((el) => {
    const parent = (el.parentElement as HTMLElement).getBoundingClientRect();
    const table = el.getBoundingClientRect();
    return { left: table.left - parent.left, right: parent.right - table.right };
  });
  expect(nested.left).toBeGreaterThanOrEqual(0);
  expect(nested.right).toBeGreaterThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath('desktop.png') });

  await widenColumns(page);
  await expect
    .poll(() => page.locator(WRAPPER).evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeGreaterThan(100);
  const sticky = await page.locator(WRAPPER).evaluate((el) => {
    const row = el.querySelector('tbody > tr:nth-child(2)') as HTMLTableRowElement;
    const first = row.cells[0].getBoundingClientRect().left;
    const second = row.cells[1].getBoundingClientRect().left;
    el.scrollLeft = 300;
    return {
      scrollLeft: el.scrollLeft,
      firstShift: row.cells[0].getBoundingClientRect().left - first,
      secondShift: second - row.cells[1].getBoundingClientRect().left,
    };
  });
  expect(sticky.scrollLeft).toBe(300);
  expect(Math.abs(sticky.firstShift)).toBeLessThan(2);
  expect(sticky.secondShift).toBeGreaterThan(290);
  await expectPaneBounds(page);
  await page.locator(WRAPPER).evaluate((el) => {
    el.scrollLeft = 0;
  });
  const cell = page.locator(`${WRAPPER} tbody > tr:nth-child(2) > td`).first();
  await cell.click();
  await page.keyboard.press('End');
  await page.keyboard.type('-edited');
  await expect(cell).toContainText('Alpha-edited');
  await page.getByRole('button', { name: 'Row options', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await cell.hover();
  const addRow = page.locator('.ok-table-insert-row').first();
  await addRow.click();
  await expect(page.locator(`${WRAPPER} tbody > tr`)).toHaveCount(4);
  await page.locator(WRAPPER).evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await page.locator(`${WRAPPER} tbody > tr:nth-child(2) > td`).last().hover();
  await page.locator('.ok-table-insert-column').first().click();
  await expect(page.locator(`${WRAPPER} tbody > tr`).first().locator('th')).toHaveCount(7);

  await page.setViewportSize({ width: 1400, height: 900 });
  await expect.poll(async () => (await geometry(page)).pane.width).toBeLessThan(desktop.pane.width);
  await expectPaneBounds(page);
  const medium = await geometry(page);
  expect(medium.pane.width).toBeGreaterThanOrEqual(640);
  expect(medium.table.left).toBeLessThan(medium.prose.left);
  expect(medium.table.right).toBeGreaterThan(medium.prose.right);
  await page.screenshot({ path: testInfo.outputPath('medium.png') });

  await page.setViewportSize({ width: 850, height: 900 });
  await expect.poll(async () => (await geometry(page)).pane.width).toBeLessThan(640);
  await expectPaneBounds(page);
  const narrow = await geometry(page);
  expect(narrow.table.left).toBeGreaterThanOrEqual(narrow.prose.left);
  expect(narrow.table.right).toBeLessThanOrEqual(narrow.prose.right);
  await page.locator('.ok-table-insert-column').first().click();
  await expect(page.locator(`${WRAPPER} tbody > tr`).first().locator('th')).toHaveCount(8);
  await expectPaneBounds(page);
  await page.screenshot({ path: testInfo.outputPath('narrow.png') });
  await page.setViewportSize({ width: 2200, height: 1000 });
  await page.getByTestId('editor-new-tab-button').click();
  await page.locator('[data-editor-tab-sortable]').first().click({ button: 'right' });
  await page.getByTestId('editor-tab-context-split-right').click();
  await expect(page.locator('[data-editor-pane-tabs]')).toHaveCount(2);
  await expect
    .poll(async () => (await geometry(page)).pane.width)
    .toBeLessThan(desktop.pane.width / 1.5);
  await expectPaneBounds(page);
  await page.screenshot({ path: testInfo.outputPath('split.png') });
  await page.emulateMedia({ media: 'print' });
  const print = await geometry(page);
  expect(Math.abs(print.table.left - print.prose.left)).toBeLessThan(1);
  expect(Math.abs(print.table.right - print.prose.right)).toBeLessThan(1);
});

test.describe('touch layout', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('phone tables scroll without widening the reading column or page', async ({
    page,
    api,
  }, testInfo) => {
    await openTable(page, api, MARKDOWN.split('\n>')[0]);
    await expectPaneBounds(page);
    const g = await geometry(page);
    expect(g.pane.width - g.prose.width).toBeCloseTo(32, 0);
    await widenColumns(page, 80);
    const firstCell = page.locator(`${WRAPPER} tbody > tr`).first().locator('th').first();
    await expect
      .poll(() => firstCell.evaluate((cell) => Math.round(cell.getBoundingClientRect().width)))
      .toBeLessThan(96);
    await widenColumns(page, 120);
    await expect
      .poll(() => page.locator(WRAPPER).evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeGreaterThan(100);
    await page.locator(WRAPPER).evaluate((el) => {
      el.scrollLeft = 120;
    });
    expect(await page.locator(WRAPPER).evaluate((el) => el.scrollLeft)).toBe(120);
    await expectPaneBounds(page);
    await page.screenshot({ path: testInfo.outputPath('phone.png') });
    await page.setViewportSize({ width: 850, height: 900 });
    await expectPaneBounds(page);
  });
});

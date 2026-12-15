import { expect, test, waitForActiveProviderSynced } from './_helpers';

// WARN: trace DOM snapshots force layouts that this file's LayoutCount assertion counts.
test.use({ trace: 'off' });

const LONG_TABLE_MARKDOWN = `# Metric Tracker

| Metric | Count | Revenue | Growth |
|--------|-------|---------|--------|
| Alpha | 100 | 1250 | 42.0% |
| Beta | 107 | 1293 | 44.0% |
| Gamma | 114 | 1336 | 46.0% |
| Delta | 121 | 1379 | 48.0% |
| Epsilon | 128 | 1422 | 50.0% |
| Zeta | 135 | 1465 | 52.0% |
| Eta | 142 | 1508 | 54.0% |
| Theta | 149 | 1551 | 56.0% |
| Iota | 156 | 1594 | 58.0% |
| Kappa | 163 | 1637 | 60.0% |
| Lambda | 170 | 1680 | 62.0% |
| Mu | 177 | 1723 | 64.0% |
| Nu | 184 | 1766 | 66.0% |
| Xi | 191 | 1809 | 68.0% |
| Omicron | 198 | 1852 | 70.0% |
| Pi | 205 | 1895 | 72.0% |
| Rho | 212 | 1938 | 74.0% |
| Sigma | 219 | 1981 | 76.0% |
| Tau | 226 | 2024 | 78.0% |
| Upsilon | 233 | 2067 | 80.0% |
| Phi | 240 | 2110 | 82.0% |
| Chi | 247 | 2153 | 84.0% |
| Psi | 254 | 2196 | 86.0% |
| Omega | 261 | 2239 | 88.0% |
| Alpha-2 | 268 | 2282 | 90.0% |

## Notes

${Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of trailing prose so the table can scroll fully out of view.`).join('\n\n')}
`;

const WIDE_TABLE_MARKDOWN = `# Monthly KPIs

| Metric | January | February | March | April | May | Total |
|--------|---------|----------|-------|-------|-----|-------|
| Alpha | 100 | 105 | 110 | 115 | 120 | 550 |
| Beta | 112 | 117 | 122 | 127 | 132 | 610 |
| Gamma | 124 | 129 | 134 | 139 | 144 | 670 |
| Delta | 136 | 141 | 146 | 151 | 156 | 730 |
| Epsilon | 148 | 153 | 158 | 163 | 168 | 790 |
| Zeta | 160 | 165 | 170 | 175 | 180 | 850 |
| Eta | 172 | 177 | 182 | 187 | 192 | 910 |
| Theta | 184 | 189 | 194 | 199 | 204 | 970 |
`;

const VIRTUALIZED_TABLE_MARKDOWN = `# Long Report

${Array.from({ length: 40 }, (_, i) => `Intro paragraph ${i + 1} above the table.`).join('\n\n')}

## Data

| Metric | One | Two | Three | Four | Five |
|--------|-----|-----|-------|------|------|
${Array.from({ length: 200 }, (_, i) => `| Row-${i + 1} | ${i} | ${i * 2} | ${i * 3} | ${i * 4} | ${i * 5} |`).join('\n')}

## Appendix

${Array.from({ length: 40 }, (_, i) => `Closing paragraph ${i + 1} below the table.`).join('\n\n')}
`;

const PROSE_ABOVE_MARKDOWN = `# Spec Doc

## Background

${Array.from({ length: 28 }, (_, i) => `Background paragraph ${i + 1} with enough words to take a realistic amount of vertical space in the document flow.`).join('\n\n')}

## Risk Table

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|------------|--------|------------|
${Array.from({ length: 12 }, (_, i) => `| R${i + 1} | Agent markdown write path ${i + 1} has higher latency than direct construction in the editor | LOW | LOW | Agent writes are at section level, parse and update adds only a few milliseconds which is negligible at realistic intervals ${i + 1} |`).join('\n')}

## Appendix

${Array.from({ length: 28 }, (_, i) => `Appendix paragraph ${i + 1} below the table so the document keeps scrolling.`).join('\n\n')}
`;

const TRACKER_WORDS = [
  'status',
  'owner',
  'cloud',
  'editor',
  'shipped',
  'blocked',
  'review',
  'tracker',
  'launch',
  'sidebar',
];
const trackerWords = (count: number, seed: number) =>
  Array.from({ length: count }, (_, i) => TRACKER_WORDS[(i * 7 + seed) % 10]).join(' ');
const trackerTable = (seed: number) =>
  [
    '| Col 1 | Col 2 | Col 3 | Col 4 | Col 5 |',
    '| --- | --- | --- | --- | --- |',
    ...Array.from(
      { length: 20 },
      (_, r) =>
        `| Item ${seed}-${r} | ${[1, 2, 3, 4].map((c) => trackerWords(4 + ((r + c) % 4), r + c)).join(' | ')} |`,
    ),
  ].join('\n');
const trackerParagraphs = (count: number, seed: number) =>
  Array.from({ length: count }, (_, i) => `${trackerWords(30, i + seed)}.`).join('\n\n');
const TWO_TABLE_TRACKER_MARKDOWN = `# Tracker

${trackerParagraphs(6, 1)}

## A

${trackerTable(1)}

${trackerParagraphs(8, 2)}

## B

${trackerTable(2)}

${trackerParagraphs(8, 3)}
`;

const SCROLL_SELECTOR = '[data-testid="editor-scroll-container"]';

async function hoverHeaderBorder(
  page: Parameters<typeof test>[1]['page'],
  colIndex: number,
): Promise<{ x: number; y: number }> {
  const border = await page.evaluate((idx) => {
    const row = document
      .querySelector('.ProseMirror .tableWrapper > table > tbody')
      ?.querySelector('tr') as HTMLTableRowElement | null;
    const r = row?.cells[idx]?.getBoundingClientRect();
    return r ? { x: r.right - 1, y: r.top + r.height / 2 } : null;
  }, colIndex);
  if (!border) throw new Error(`no header cell at index ${colIndex}`);
  await page.mouse.move(border.x, border.y);
  await page.mouse.move(border.x, border.y);
  await page.locator('.column-resize-handle').first().waitFor({ state: 'attached' });
  return border;
}

test.setTimeout(60_000);

const twoFrames = (page: Parameters<typeof test>[1]['page']) =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );

async function waitForQuiescence(
  page: Parameters<typeof test>[1]['page'],
  selector: string,
): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __okPrevH?: number; __okStable?: number };
    w.__okPrevH = undefined;
    w.__okStable = 0;
  });
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return false;
      const w = window as unknown as { __okPrevH?: number; __okStable?: number };
      const h = el.scrollHeight;
      if (w.__okPrevH === h) {
        w.__okStable = (w.__okStable ?? 0) + 1;
      } else {
        w.__okStable = 0;
        w.__okPrevH = h;
      }
      return (w.__okStable ?? 0) >= 4;
    },
    selector,
    { timeout: 20_000, polling: 120 },
  );
}

async function scrollAndReadFreeze(
  page: Parameters<typeof test>[1]['page'],
  top: number,
): Promise<{
  frozen: boolean;
  shiftPx: number;
  pinErrorPx: number;
  syncShiftErrorPx: number | null;
}> {
  const settled = await page.evaluate(
    ({ sel, top }) =>
      new Promise<{ shiftPx: number; pinErrorPx: number }>((resolve) => {
        const scrollEl = document.querySelector(sel) as HTMLElement | null;
        scrollEl?.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
        const started = performance.now();
        const tick = (): void => {
          const firstRow = document
            .querySelector('.ProseMirror .tableWrapper > table > tbody')
            ?.querySelector('tr') as HTMLTableRowElement | null;
          const cell = firstRow?.cells[0];
          if (!scrollEl || !cell) {
            resolve({ shiftPx: Number.NaN, pinErrorPx: Number.NaN });
            return;
          }
          const t = getComputedStyle(cell).transform;
          const shiftPx = t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
          const expectedTop = scrollEl.getBoundingClientRect().top;
          const pinErrorPx = Math.abs(cell.getBoundingClientRect().top - expectedTop);
          if (pinErrorPx < 2 || performance.now() - started > 5_000) {
            resolve({ shiftPx, pinErrorPx });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { sel: SCROLL_SELECTOR, top },
  );

  let syncShiftErrorPx = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3 && !(syncShiftErrorPx < 1.5); attempt++) {
    syncShiftErrorPx = await page.evaluate(
      ({ sel, step }) =>
        new Promise<number>((resolve) => {
          const scrollEl = document.querySelector(sel) as HTMLElement | null;
          const cell = (
            document.querySelector(
              '.ProseMirror .tableWrapper > table > tbody tr',
            ) as HTMLTableRowElement | null
          )?.cells[0];
          if (!scrollEl || !cell) {
            resolve(Number.NaN);
            return;
          }
          const read = (): number => {
            const t = getComputedStyle(cell).transform;
            return t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
          };
          const beforeShift = read();
          const beforeTop = scrollEl.scrollTop;
          scrollEl.scrollTo({ top: beforeTop + step, behavior: 'instant' as ScrollBehavior });
          requestAnimationFrame(() => {
            const scrolled = scrollEl.scrollTop - beforeTop;
            resolve(Math.abs(read() - beforeShift - scrolled));
          });
        }),
      { sel: SCROLL_SELECTOR, step: 40 },
    );
  }

  const final = await page.evaluate(
    ({ sel }) =>
      new Promise<{ shiftPx: number; pinErrorPx: number }>((resolve) => {
        const scrollEl = document.querySelector(sel) as HTMLElement | null;
        const started = performance.now();
        const tick = (): void => {
          const firstRow = document
            .querySelector('.ProseMirror .tableWrapper > table > tbody')
            ?.querySelector('tr') as HTMLTableRowElement | null;
          const cell = firstRow?.cells[0];
          if (!scrollEl || !cell) {
            resolve({ shiftPx: Number.NaN, pinErrorPx: Number.NaN });
            return;
          }
          const t = getComputedStyle(cell).transform;
          const shiftPx = t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
          const expectedTop = scrollEl.getBoundingClientRect().top;
          const pinErrorPx = Math.abs(cell.getBoundingClientRect().top - expectedTop);
          if (pinErrorPx < 2 || performance.now() - started > 5_000) {
            resolve({ shiftPx, pinErrorPx });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { sel: SCROLL_SELECTOR },
  );

  return {
    frozen: final.shiftPx > 0.5,
    shiftPx: final.shiftPx,
    pinErrorPx: Math.max(settled.pinErrorPx, final.pinErrorPx),
    syncShiftErrorPx,
  };
}

test('no freeze before the table reaches the tab row', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('ok-acp-follow-file-v1', '0');
  });
  await api.seedDocs([{ name: 'frozen-hdr-long-1', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-1.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await twoFrames(page);
  const shiftPx = await page.evaluate(() => {
    const cell = document.querySelector('.ProseMirror .tableWrapper > table > tbody tr > th');
    if (!cell) return Number.NaN;
    const t = getComputedStyle(cell).transform;
    return t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
  });
  expect(shiftPx).toBe(0);
  const occluderOpacity = await page.evaluate(() => {
    const cell = document.querySelector('.ProseMirror .tableWrapper > table > tbody tr > th');
    return cell ? getComputedStyle(cell, '::before').opacity : '';
  });
  expect(occluderOpacity).toBe('0');
  const unfrozenStacking = await page.evaluate(() => {
    const row = document.querySelector(
      '.ProseMirror .tableWrapper > table > tbody > tr',
    ) as HTMLTableRowElement | null;
    if (!row) return null;
    return {
      cornerZ: getComputedStyle(row.cells[0]).zIndex,
      headerZ: getComputedStyle(row.cells[1]).zIndex,
    };
  });
  expect(unfrozenStacking).toEqual({ cornerZ: '4', headerZ: '2' });
  await hoverHeaderBorder(page, 1);
  const resizeStacking = await page.evaluate(() => {
    const row = document.querySelector(
      '.ProseMirror .tableWrapper > table > tbody > tr',
    ) as HTMLTableRowElement;
    return {
      handleInHovered: row.cells[1].querySelector(':scope > .column-resize-handle') !== null,
      hoveredZ: getComputedStyle(row.cells[1]).zIndex,
      nextZ: getComputedStyle(row.cells[2]).zIndex,
    };
  });
  expect(resizeStacking).toEqual({ handleInHovered: true, hoveredZ: '3', nextZ: '2' });
  const mixedRowStacking = await page.evaluate(() => {
    const host = document.createElement('div');
    host.className = 'ProseMirror';
    host.innerHTML =
      '<div class="tableWrapper"><table><tbody>' +
      '<tr><th>a</th><td>b<div class="column-resize-handle"></div></td><td>c</td></tr>' +
      '<tr><th>d</th><td>e</td><td>f</td></tr>' +
      '</tbody></table></div>' +
      '<div class="tableWrapper"><table><tbody>' +
      '<tr><td>g</td><td>h</td></tr><tr><td>i</td><td>j</td></tr>' +
      '</tbody></table></div>';
    document.body.append(host);
    const z = (el: Element | null | undefined) => (el ? getComputedStyle(el).zIndex : 'missing');
    const [mixed, plain] = Array.from(host.querySelectorAll('table'));
    const result = {
      mixedCorner: z(mixed.rows[0].cells[0]),
      mixedHandleCell: z(mixed.rows[0].cells[1]),
      mixedFrozenTd: z(mixed.rows[0].cells[2]),
      mixedBodyTd: z(mixed.rows[1].cells[2]),
      mixedFrozenTdOccluder: getComputedStyle(mixed.rows[0].cells[2], '::before').content,
      mixedFrozenTdBackground: getComputedStyle(mixed.rows[0].cells[2]).backgroundColor,
      plainFirstRowTd: z(plain.rows[0].cells[1]),
    };
    host.remove();
    return result;
  });
  const { mixedFrozenTdBackground, ...mixedStacking } = mixedRowStacking;
  expect(mixedStacking).toEqual({
    mixedCorner: '4',
    mixedHandleCell: '3',
    mixedFrozenTd: '2',
    mixedBodyTd: 'auto',
    mixedFrozenTdOccluder: '""',
    plainFirstRowTd: 'auto',
  });
  expect(mixedFrozenTdBackground).not.toBe('rgba(0, 0, 0, 0)');
  await page.screenshot({ path: testInfo.outputPath('unscrolled.png') });
});

test('header row pins below the tab row on mid-table scroll', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-long-2', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-2.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const state = await scrollAndReadFreeze(page, 260);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  const occluder = await page.evaluate(() => {
    const cell = (
      document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLTableRowElement
    ).cells[0];
    const s = getComputedStyle(cell, '::before');
    return s.opacity;
  });
  expect(occluder).toBe('1');
  await page.emulateMedia({ media: 'print' });
  const printed = await page.evaluate(() => {
    const cell = (
      document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLTableRowElement
    ).cells[0];
    return {
      transform: getComputedStyle(cell).transform,
      occluderOpacity: getComputedStyle(cell, '::before').opacity,
    };
  });
  await page.emulateMedia({ media: 'screen' });
  expect(printed).toEqual({ transform: 'none', occluderOpacity: '0' });
  await page.screenshot({ path: testInfo.outputPath('frozen-mid.png') });
});

async function pixelAt(
  page: Parameters<typeof test>[1]['page'],
  point: { x: number; y: number },
): Promise<[number, number, number]> {
  const png = (await page.screenshot({ clip: { ...point, width: 1, height: 1 } })).toString(
    'base64',
  );
  return page.evaluate(async (png) => {
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    ctx.drawImage(img, 0, 0);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b] as [number, number, number];
  }, png);
}

async function cellInnerCornerPixel(
  page: Parameters<typeof test>[1]['page'],
  rowIndex: number,
  cellIndex: number,
): Promise<[number, number, number]> {
  const point = await page.evaluate(
    ({ rowIndex, cellIndex }) => {
      const row = document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr')[
        rowIndex
      ] as HTMLTableRowElement;
      const r = row.cells[cellIndex].getBoundingClientRect();
      return { x: Math.round(r.right - 6), y: Math.round(r.bottom - 4) };
    },
    { rowIndex, cellIndex },
  );
  return pixelAt(page, point);
}

function expectSameColor(actual: [number, number, number], expected: [number, number, number]) {
  for (let channel = 0; channel < 3; channel++) {
    expect(Math.abs(actual[channel] - expected[channel])).toBeLessThan(3);
  }
}

async function dragSelectCells(
  page: Parameters<typeof test>[1]['page'],
  rowIndex: number,
  fromCell: number,
  toCell: number,
): Promise<void> {
  const cells = page
    .locator('.ProseMirror .tableWrapper > table > tbody tr')
    .nth(rowIndex)
    .locator('td');
  await cells.nth(fromCell).dragTo(cells.nth(toCell));
}

async function scrollTopPlacingRow(
  page: Parameters<typeof test>[1]['page'],
  rowIndex: number,
  rowTopBelowToolbarPx: number,
): Promise<number> {
  return page.evaluate(
    ({ sel, rowIndex, offset }) => {
      const scrollEl = document.querySelector(sel) as HTMLElement;
      const row = document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr')[
        rowIndex
      ] as HTMLTableRowElement;
      const bandTop = scrollEl.getBoundingClientRect().top;
      return scrollEl.scrollTop + row.getBoundingClientRect().top - bandTop - offset;
    },
    { sel: SCROLL_SELECTOR, rowIndex, offset: rowTopBelowToolbarPx },
  );
}

async function scrollToFrozen(
  page: Parameters<typeof test>[1]['page'],
  top: number,
): Promise<void> {
  await page.evaluate(
    ({ sel, top }) => {
      const scrollEl = document.querySelector(sel) as HTMLElement;
      scrollEl.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
    },
    { sel: SCROLL_SELECTOR, top },
  );
  await expect
    .poll(() =>
      page.evaluate(
        ({ sel }) => {
          const scrollEl = document.querySelector(sel) as HTMLElement;
          const cell = (
            document.querySelector(
              '.ProseMirror .tableWrapper > table > tbody tr',
            ) as HTMLTableRowElement
          ).cells[0];
          const bandTop = scrollEl.getBoundingClientRect().top;
          return Math.abs(cell.getBoundingClientRect().top - bandTop) < 2;
        },
        { sel: SCROLL_SELECTOR },
      ),
    )
    .toBe(true);
  await twoFrames(page);
}

async function readHeaderAndBubbleMenu(page: Parameters<typeof test>[1]['page']): Promise<{
  header: { top: number; bottom: number };
  menu: { top: number; bottom: number } | null;
}> {
  return page.evaluate(() => {
    const row = document.querySelector(
      '.ProseMirror .tableWrapper > table > tbody tr',
    ) as HTMLTableRowElement;
    const h = row.cells[0].getBoundingClientRect();
    const menu = document.querySelector<HTMLElement>('[data-testid="bubble-menu-bar"]');
    const m = menu?.getBoundingClientRect();
    const shown = menu && m && m.height > 0 && getComputedStyle(menu).visibility === 'visible';
    return {
      header: { top: h.top, bottom: h.bottom },
      menu: shown ? { top: m.top, bottom: m.bottom } : null,
    };
  });
}

test('a table drag keeps the pressed cell as its anchor after a wheel scroll', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'table-drag-wheel-anchor', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/table-drag-wheel-anchor.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 200));

  const cells = page.locator('.ProseMirror .tableWrapper > table > tbody tr').nth(8).locator('td');
  const expectedSelection = await cells.evaluateAll((elements) => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const from = elements[0];
    const to = elements[3];
    if (!from || !to) throw new Error('table drag cells not found');
    return {
      type: 'cell',
      anchor: editor.state.doc.resolve(editor.view.posAtDOM(from, 0)).before(),
      head: editor.state.doc.resolve(editor.view.posAtDOM(to, 0)).before(),
    };
  });
  const source = await cells.nth(0).boundingBox();
  if (!source) throw new Error('table drag source not visible');
  const scroll = page.locator(SCROLL_SELECTOR);
  const scrollTop = await scroll.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  try {
    await page.mouse.wheel(0, -scrollTop);
    await expect(scroll).toHaveJSProperty('scrollTop', 0);
    const target = await cells.nth(3).boundingBox();
    if (!target) throw new Error('table drag target not visible');
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  } finally {
    await page.mouse.up();
  }
  const actualSelection = await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    return editor.state.selection.toJSON();
  });
  await testInfo.attach('drag-selection.json', {
    body: JSON.stringify({ expectedSelection, actualSelection }),
    contentType: 'application/json',
  });
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(4);
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveText([
    'Theta',
    '149',
    '1551',
    '56.0%',
  ]);
  expect(actualSelection).toEqual(expectedSelection);
});

test('a table drag stops when the pressed cell disappears', async ({ page, api, workerServer }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await api.seedDocs([{ name: 'table-drag-removed-anchor', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/table-drag-removed-anchor.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 200));

  const rows = page.locator('.ProseMirror .tableWrapper > table > tbody tr');
  const cells = rows.nth(8).locator('td');
  await expect(cells.nth(0)).toHaveText('Theta');
  await cells.nth(0).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const editor = window.__activeEditor;
        if (!editor) throw new Error('window.__activeEditor not set');
        return editor.isActive('table');
      }),
    )
    .toBe(true);
  const pressed = await cells.nth(0).elementHandle();
  if (!pressed) throw new Error('table drag source missing');
  const source = await cells.nth(0).boundingBox();
  if (!source) throw new Error('table drag source not visible');
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  try {
    const deleted = await page.evaluate(() => {
      const editor = window.__activeEditor;
      if (!editor) throw new Error('window.__activeEditor not set');
      return editor.commands.deleteRow();
    });
    expect(deleted).toBe(true);
    await expect.poll(() => pressed.evaluate((cell) => cell.isConnected)).toBe(false);
    await expect(rows).toHaveCount(25);
    await expect(cells.nth(0)).toHaveText('Iota');
    const target = await cells.nth(3).boundingBox();
    if (!target) throw new Error('table drag target not visible');
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  } finally {
    await page.mouse.up();
  }
  await twoFrames(page);
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('a selected row scrolled beneath the frozen header does not tint it', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-cell-selection', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-cell-selection.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const headerHeight = await page.evaluate(
    () =>
      (
        document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLElement
      ).getBoundingClientRect().height,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 200));
  await dragSelectCells(page, 8, 0, 3);
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(4);
  const clearHeader = await cellInnerCornerPixel(page, 0, 2);

  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 0));
  const rowTop = await page.evaluate(
    () =>
      (
        document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr')[8] as HTMLElement
      ).getBoundingClientRect().top,
  );
  const { header } = await readHeaderAndBubbleMenu(page);
  expect(rowTop).toBeLessThan(header.bottom - headerHeight / 2);
  const overSelectedRow = await cellInnerCornerPixel(page, 0, 2);
  await page.screenshot({ path: testInfo.outputPath('selected-row-under-frozen-header.png') });
  expectSameColor(overSelectedRow, clearHeader);
});

test('a selected cell scrolled beneath the sticky first column does not tint it', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-col-cell-selection', markdown: WIDE_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-col-cell-selection.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  for (const colIndex of [5, 4, 3, 2, 1, 0]) {
    const border = await hoverHeaderBorder(page, colIndex);
    await page.mouse.down();
    await page.mouse.move(border.x + 70, border.y, { steps: 6 });
    await page.mouse.up();
    await twoFrames(page);
  }
  await waitForQuiescence(page, SCROLL_SELECTOR);

  await dragSelectCells(page, 2, 1, 2);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(
          (
            document.querySelectorAll(
              '.ProseMirror .tableWrapper > table > tbody tr',
            )[2] as HTMLTableRowElement
          ).cells,
        ).map((cell) => cell.classList.contains('selectedCell')),
      ),
    )
    .toEqual([false, true, true, false, false, false, false]);
  await page.mouse.move(5, 5);
  const clearStickyCell = await cellInnerCornerPixel(page, 2, 0);
  const tintedCell = await cellInnerCornerPixel(page, 2, 1);
  const untintedCell = await cellInnerCornerPixel(page, 3, 1);
  expect(
    Math.max(...tintedCell.map((value, channel) => Math.abs(value - untintedCell[channel]))),
  ).toBeGreaterThanOrEqual(6);

  const scrolled = await page.evaluate(() => {
    const wrapper = document.querySelector('.ProseMirror .tableWrapper') as HTMLElement;
    wrapper.scrollLeft = 80;
    return wrapper.scrollLeft;
  });
  expect(scrolled).toBeGreaterThan(20);
  await twoFrames(page);
  const covered = await page.evaluate(() => {
    const row = document.querySelectorAll(
      '.ProseMirror .tableWrapper > table > tbody tr',
    )[2] as HTMLTableRowElement;
    const sticky = row.cells[0].getBoundingClientRect();
    const selected = row.cells[1].getBoundingClientRect();
    const probeX = Math.round(sticky.right - 6);
    return selected.left < probeX && probeX < selected.right;
  });
  expect(covered).toBe(true);
  const overSelectedCell = await cellInnerCornerPixel(page, 2, 0);
  await page.screenshot({ path: testInfo.outputPath('selected-cell-under-sticky-column.png') });
  expectSameColor(overSelectedCell, clearStickyCell);
});

test('the bubble menu stays off the frozen header and hides under it', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-bubble-menu', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-bubble-menu.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const word = page
    .locator('.ProseMirror .tableWrapper > table > tbody tr')
    .nth(12)
    .locator('td p');
  await word.first().dblclick({ position: { x: 6, y: 6 } });
  const menu = page.getByTestId('bubble-menu-bar');
  await expect(menu).toBeVisible();

  const headerHeight = await page.evaluate(
    () =>
      (
        document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLElement
      ).getBoundingClientRect().height,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 12, headerHeight + 12));
  await expect
    .poll(async () => {
      const { header, menu } = await readHeaderAndBubbleMenu(page);
      return menu !== null && (menu.top >= header.bottom - 0.5 || menu.bottom <= header.top + 0.5);
    })
    .toBe(true);
  await page.screenshot({ path: testInfo.outputPath('bubble-menu-below-frozen-header.png') });

  await scrollToFrozen(page, await scrollTopPlacingRow(page, 12, 0));
  await expect.poll(async () => (await readHeaderAndBubbleMenu(page)).menu).toBeNull();
});

test('a document height change keeps the frozen header on its existing animations', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([{ name: 'frozen-hdr-long-grow', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-grow.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const before = await scrollAndReadFreeze(page, 260);
  expect(before.frozen).toBe(true);

  const scrollHeightGrowth = await page.evaluate(async (sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const cells = Array.from(
      (
        document.querySelector(
          '.ProseMirror .tableWrapper > table > tbody tr',
        ) as HTMLTableRowElement
      ).cells,
    );
    (window as unknown as { __okHeaderAnimations?: Animation[][] }).__okHeaderAnimations =
      cells.map((cell) => cell.getAnimations({ subtree: true }));
    const heightBefore = scrollEl.scrollHeight;
    const spacer = document.createElement('div');
    spacer.style.height = '600px';
    document.querySelector('.ProseMirror')?.parentElement?.append(spacer);
    await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return scrollEl.scrollHeight - heightBefore;
  }, SCROLL_SELECTOR);
  expect(scrollHeightGrowth).toBeGreaterThanOrEqual(600);

  const after = await scrollAndReadFreeze(page, 300);
  expect(after.frozen).toBe(true);
  expect(after.pinErrorPx).toBeLessThan(2);
  const sameAnimations = await page.evaluate(() => {
    const saved = (window as unknown as { __okHeaderAnimations: Animation[][] })
      .__okHeaderAnimations;
    const cells = Array.from(
      (
        document.querySelector(
          '.ProseMirror .tableWrapper > table > tbody tr',
        ) as HTMLTableRowElement
      ).cells,
    );
    return cells.every((cell, i) => {
      const current = cell.getAnimations({ subtree: true });
      const prior = saved[i] ?? [];
      return (
        current.length > 0 &&
        current.length === prior.length &&
        current.every((animation) => prior.includes(animation))
      );
    });
  });
  expect(sameAnimations).toBe(true);
});

test('a window resize round trip leaves an on-screen frozen header pinned under the tab row', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await page.setViewportSize({ width: 1512, height: 656 });
  await api.seedDocs([{ name: 'frozen-hdr-resize', markdown: TWO_TABLE_TRACKER_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-resize.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const readSecondTable = (scroll: boolean) =>
    page.evaluate(
      ({ sel, scroll }) =>
        new Promise<{ shiftPx: number; pinErrorPx: number }>((resolve) => {
          const scrollEl = document.querySelector(sel) as HTMLElement;
          const table = document.querySelectorAll<HTMLTableElement>(
            '.ProseMirror .tableWrapper > table',
          )[1];
          if (scroll)
            scrollEl.scrollTo({
              top:
                scrollEl.scrollTop +
                table.getBoundingClientRect().top -
                scrollEl.getBoundingClientRect().top +
                300,
              behavior: 'instant' as ScrollBehavior,
            });
          const started = performance.now();
          const tick = (): void => {
            const cell = table.tBodies[0].rows[0].cells[0];
            const transform = getComputedStyle(cell).transform;
            const shiftPx = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42;
            const expectedTop = scrollEl.getBoundingClientRect().top;
            const pinErrorPx = Math.abs(cell.getBoundingClientRect().top - expectedTop);
            if (pinErrorPx < 2 || performance.now() - started > 3_000) {
              resolve({ shiftPx, pinErrorPx });
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      { sel: SCROLL_SELECTOR, scroll },
    );
  const before = await readSecondTable(true);
  expect(before.shiftPx).toBeGreaterThan(0.5);
  expect(before.pinErrorPx).toBeLessThan(2);

  await page.setViewportSize({ width: 1000, height: 656 });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await page.setViewportSize({ width: 1512, height: 656 });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const after = await readSecondTable(false);
  await page.screenshot({ path: testInfo.outputPath('after-resize.png') });
  expect(after.shiftPx).toBeGreaterThan(0.5);
  expect(after.pinErrorPx).toBeLessThan(2);
});

test('a browser that rejects ViewTimeline construction still pins the header', async ({
  page,
  api,
  workerServer,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as { ViewTimeline?: unknown; __okViewTimelineThrows: number };
    w.__okViewTimelineThrows = 0;
    w.ViewTimeline = class {
      constructor() {
        w.__okViewTimelineThrows++;
        throw new TypeError('ViewTimeline is not supported');
      }
    };
  });
  await api.seedDocs([{ name: 'frozen-hdr-long-vt-reject', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-vt-reject.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const state = await scrollAndReadFreeze(page, 260);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  const throws = await page.evaluate(
    () => (window as unknown as { __okViewTimelineThrows: number }).__okViewTimelineThrows,
  );
  expect(throws).toBe(1);
});

test('header row stays pinned on deep scroll and releases past the table', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-long-3', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-3.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const state = await scrollAndReadFreeze(page, 620);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  await page.screenshot({ path: testInfo.outputPath('frozen-deep.png') });

  await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    el?.scrollTo({ top: 5_000, behavior: 'instant' as ScrollBehavior });
  }, SCROLL_SELECTOR);
  await page.waitForFunction(
    () => {
      const table = document.querySelector('.ProseMirror .tableWrapper > table');
      const firstRow = table?.querySelector('tbody tr') as HTMLTableRowElement | null;
      const cell = firstRow?.cells[0];
      if (!table || !firstRow || !cell) return false;
      const maxShift =
        table.getBoundingClientRect().height - firstRow.getBoundingClientRect().height;
      const t = getComputedStyle(cell).transform;
      const shift = t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
      return Math.abs(shift - Math.max(0, maxShift)) < 2;
    },
    undefined,
    { timeout: 5_000, polling: 'raf' },
  );
});

test('first column stays pinned during horizontal scroll after column resize', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-wide', markdown: WIDE_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-wide.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  for (const colIndex of [5, 4, 3, 2, 1, 0]) {
    const border = await hoverHeaderBorder(page, colIndex);
    await page.mouse.down();
    await page.mouse.move(border.x + 70, border.y, { steps: 6 });
    await page.mouse.up();
    await twoFrames(page);
  }
  const cellCenter = await page.evaluate(() => {
    const row = document
      .querySelector('.ProseMirror .tableWrapper > table > tbody')
      ?.querySelectorAll('tr')[2] as HTMLTableRowElement | undefined;
    const r = row?.cells[1]?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  });
  if (cellCenter) await page.mouse.move(cellCenter.x, cellCenter.y);
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const sticky = await page.evaluate(() => {
    const wrapper = document.querySelector('.tableWrapper') as HTMLElement | null;
    if (!wrapper) return null;
    const row = wrapper.querySelector('table > tbody > tr:nth-child(2)') as HTMLTableRowElement;
    const beforeFirst = row.cells[0].getBoundingClientRect().left;
    const beforeSecond = row.cells[1].getBoundingClientRect().left;
    const overflow = wrapper.scrollWidth - wrapper.clientWidth;
    wrapper.scrollLeft = Math.min(260, overflow);
    return {
      overflow,
      scrollLeft: wrapper.scrollLeft,
      stickyDriftPx: Math.abs(row.cells[0].getBoundingClientRect().left - beforeFirst),
      neighborShiftPx: beforeSecond - row.cells[1].getBoundingClientRect().left,
    };
  });
  expect(sticky).not.toBeNull();
  expect(sticky?.overflow ?? 0).toBeGreaterThan(100);
  expect(sticky?.scrollLeft ?? 0).toBeGreaterThan(100);
  expect(sticky?.stickyDriftPx ?? 99).toBeLessThan(2);
  expect(sticky?.neighborShiftPx ?? 0).toBeGreaterThan(100);
  await twoFrames(page);
  await page.screenshot({ path: testInfo.outputPath('horizontal.png') });
});

test('virtualized long doc: both freezes hold on a 200-row table', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-virtual', markdown: VIRTUALIZED_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-virtual.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'attached' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const chunkState = await page.evaluate(() => {
    const wrappers = document.querySelectorAll<HTMLElement>('.ProseMirror .ok-chunk-wrapper');
    const tableChunk = document.querySelector<HTMLElement>(
      '.ProseMirror .tableWrapper.ok-chunk-wrapper',
    );
    const deepRow = document.querySelectorAll<HTMLElement>(
      '.ProseMirror .tableWrapper > table > tbody > tr',
    )[150];
    return {
      total: wrappers.length,
      tableIsChunk: tableChunk != null,
      tableCv: tableChunk ? getComputedStyle(tableChunk).contentVisibility : 'n/a',
      deepRowSkipped: deepRow ? !deepRow.checkVisibility({ contentVisibilityAuto: true }) : null,
    };
  });
  console.log(`[virtualized] ${JSON.stringify(chunkState)}`);
  expect(chunkState.total).toBeGreaterThan(50);
  expect(chunkState.tableIsChunk).toBe(true);
  expect(chunkState.tableCv).toBe('auto');

  const tableDocTop = await page.evaluate((sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const table = document.querySelector('.ProseMirror .tableWrapper > table') as HTMLElement;
    const top =
      scrollEl.scrollTop + table.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
    scrollEl.scrollTo({ top: top - 160, behavior: 'instant' as ScrollBehavior });
    return top;
  }, SCROLL_SELECTOR);
  await twoFrames(page);
  await twoFrames(page);
  for (const colIndex of [4, 3, 2, 1, 0]) {
    const border = await hoverHeaderBorder(page, colIndex);
    await page.mouse.down();
    await page.mouse.move(border.x + 80, border.y, { steps: 6 });
    await page.mouse.up();
    await twoFrames(page);
  }
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const vertical = await scrollAndReadFreeze(page, tableDocTop + 2_000);
  expect(vertical.frozen).toBe(true);
  expect(vertical.pinErrorPx).toBeLessThan(2);
  if (vertical.syncShiftErrorPx !== null) expect(vertical.syncShiftErrorPx).toBeLessThan(1.5);

  const combined = await page.evaluate(() => {
    const wrapper = document.querySelector('.tableWrapper') as HTMLElement | null;
    if (!wrapper) return null;
    const row = wrapper.querySelector('table > tbody > tr:nth-child(5)') as HTMLTableRowElement;
    const headerRow = wrapper.querySelector('table > tbody > tr') as HTMLTableRowElement;
    const beforeFirst = row.cells[0].getBoundingClientRect().left;
    const beforeSecond = row.cells[1].getBoundingClientRect().left;
    const overflow = wrapper.scrollWidth - wrapper.clientWidth;
    wrapper.scrollLeft = Math.min(200, overflow);
    return {
      overflow,
      scrollLeft: wrapper.scrollLeft,
      stickyDriftPx: Math.abs(row.cells[0].getBoundingClientRect().left - beforeFirst),
      neighborShiftPx: beforeSecond - row.cells[1].getBoundingClientRect().left,
      cornerZ: getComputedStyle(headerRow.cells[0]).zIndex,
      headerZ: getComputedStyle(headerRow.cells[1]).zIndex,
    };
  });
  expect(combined).not.toBeNull();
  expect(combined?.overflow ?? 0).toBeGreaterThan(100);
  expect(combined?.stickyDriftPx ?? 99).toBeLessThan(2);
  expect(combined?.neighborShiftPx ?? 0).toBeGreaterThan(100);
  expect(combined?.cornerZ).toBe('4');
  expect(combined?.headerZ).toBe('2');
  await twoFrames(page);
  await page.screenshot({ path: testInfo.outputPath('virtualized-combined.png') });
});

test('the header stays pinned in a prose-heavy document', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-prose', markdown: PROSE_ABOVE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-prose.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'attached' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const tableDocTop = await page.evaluate((sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const table = document.querySelector('.ProseMirror .tableWrapper > table') as HTMLElement;
    return (
      scrollEl.scrollTop + table.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top
    );
  }, SCROLL_SELECTOR);

  for (const delta of [120, 320, 520]) {
    const state = await scrollAndReadFreeze(page, tableDocTop + delta);
    expect(state.frozen).toBe(true);
    expect(state.pinErrorPx).toBeLessThan(2);
  }
  await page.screenshot({ path: testInfo.outputPath('prose-above-frozen.png') });
});

async function bodyPixelsAroundPinnedHeader(page: Parameters<typeof test>[1]['page']): Promise<{
  insideHeaderMaxDiff: number;
  belowHeaderMaxDiff: number;
}> {
  const box = await page.evaluate((sel) => {
    const scrollEl = document.querySelector<HTMLElement>(sel);
    const table = document.querySelector<HTMLElement>('.ProseMirror .tableWrapper > table');
    const headerCell = table?.querySelector<HTMLTableRowElement>('tbody tr')?.cells[0];
    if (!scrollEl || !table || !headerCell) throw new Error('no pinned table header to measure');
    const header = headerCell.getBoundingClientRect();
    const tableRect = table.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const left = Math.ceil(Math.max(tableRect.left, scrollRect.left));
    const right = Math.floor(Math.min(tableRect.right, scrollRect.left + scrollEl.clientWidth));
    return {
      headerTop: header.top,
      headerBottom: header.bottom,
      clip: {
        x: left,
        y: Math.floor(header.top - 8),
        width: right - left,
        height: Math.ceil(header.bottom - header.top) + 128,
      },
    };
  }, SCROLL_SELECTOR);
  const shown = (await page.screenshot({ clip: box.clip })).toString('base64');
  const hideBodyContent = await page.addStyleTag({
    content:
      '.ProseMirror .tableWrapper > table > tbody > tr:not(:first-child) > :is(td, th) > * { visibility: hidden !important; }',
  });
  await twoFrames(page);
  const hidden = (await page.screenshot({ clip: box.clip })).toString('base64');
  await hideBodyContent.evaluate((style) => style.remove());
  await twoFrames(page);
  return page.evaluate(
    async ({ shown, hidden, box }) => {
      const decode = async (png: string): Promise<ImageData> => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      };
      const a = await decode(shown);
      const b = await decode(hidden);
      const scale = a.width / box.clip.width;
      const maxDiff = (fromCss: number, toCss: number): number => {
        const from = Math.ceil((fromCss - box.clip.y) * scale);
        const to = Math.min(Math.floor((toCss - box.clip.y) * scale), a.height);
        let max = 0;
        for (let y = Math.max(from, 0); y < to; y++) {
          for (let x = 0; x < a.width; x++) {
            const i = (y * a.width + x) * 4;
            for (let c = 0; c < 3; c++)
              max = Math.max(max, Math.abs(a.data[i + c] - b.data[i + c]));
          }
        }
        return max;
      };
      return {
        insideHeaderMaxDiff: maxDiff(box.headerTop - 8, box.headerBottom),
        belowHeaderMaxDiff: maxDiff(box.headerBottom + 4, box.clip.y + box.clip.height),
      };
    },
    { shown, hidden, box },
  );
}

for (const deviceScaleFactor of [1, 2]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test.describe(`at device scale ${deviceScaleFactor} in the ${colorScheme} theme`, () => {
      test.use({ deviceScaleFactor, colorScheme });

      test('body text never shows through the pinned header edges', async ({
        page,
        api,
        workerServer,
      }) => {
        const doc = `frozen-hdr-edges-${deviceScaleFactor}x-${colorScheme}`;
        await api.seedDocs([{ name: doc, markdown: PROSE_ABOVE_MARKDOWN }]);
        await page.goto(`${workerServer.baseURL}/#/${doc}.md`);
        await waitForActiveProviderSynced(page);
        await page.locator('table').first().waitFor({ state: 'attached' });
        await waitForQuiescence(page, SCROLL_SELECTOR);
        await expect
          .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
          .toBe(colorScheme === 'dark');
        await expect(page.locator('.ok-agent-insert-flash')).toHaveCount(0);

        const tableDocTop = await page.evaluate((sel) => {
          const scrollEl = document.querySelector<HTMLElement>(sel);
          const table = document.querySelector<HTMLElement>('.ProseMirror .tableWrapper > table');
          if (!scrollEl || !table) throw new Error('no table in the editor scroll container');
          return (
            scrollEl.scrollTop +
            table.getBoundingClientRect().top -
            scrollEl.getBoundingClientRect().top
          );
        }, SCROLL_SELECTOR);

        for (let step = 0; step < 12; step++) {
          const top = Math.round(tableDocTop + 300 + step * 2.5);
          await page.evaluate(
            ({ sel, top }) =>
              document.querySelector<HTMLElement>(sel)?.scrollTo({
                top,
                behavior: 'instant' as ScrollBehavior,
              }),
            { sel: SCROLL_SELECTOR, top },
          );
          await page.waitForFunction(
            ({ sel }) => {
              const scrollEl = document.querySelector<HTMLElement>(sel);
              const cell = document.querySelector<HTMLTableRowElement>(
                '.ProseMirror .tableWrapper > table > tbody tr',
              )?.cells[0];
              if (!scrollEl || !cell) return false;
              const pinnedTop = scrollEl.getBoundingClientRect().top;
              return Math.abs(cell.getBoundingClientRect().top - pinnedTop) < 2;
            },
            { sel: SCROLL_SELECTOR },
            { timeout: 5_000, polling: 'raf' },
          );
          await twoFrames(page);
          const pixels = await bodyPixelsAroundPinnedHeader(page);
          expect(
            pixels.belowHeaderMaxDiff,
            `no body text found below the header at scrollTop ${top}`,
          ).toBeGreaterThan(100);
          expect(
            pixels.insideHeaderMaxDiff,
            `body text shows inside the pinned header at scrollTop ${top}`,
          ).toBeLessThanOrEqual(8);
        }
      });
    });
  }
}

const MANY_TABLES_MARKDOWN = `# Quarterly Review

${Array.from(
  { length: 15 },
  (_, t) => `## Region ${t + 1}

${Array.from({ length: 3 }, (_, p) => `Region ${t + 1} summary paragraph ${p + 1}, long enough to wrap at a narrower editor width and push the next table down.`).join('\n\n')}

| Metric | One | Two | Three | Four |
|--------|-----|-----|-------|------|
${Array.from({ length: 10 }, (_, r) => `| Row-${t + 1}-${r + 1} | ${r} | ${r * 2} | ${r * 3} | ${r * 4} |`).join('\n')}`,
).join('\n\n')}
`;

test('an editor width change lays out once, not once per table in a skipped chunk', async ({
  page,
  api,
  workerServer,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await api.seedDocs([{ name: 'frozen-hdr-many', markdown: MANY_TABLES_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-many.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'attached' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await twoFrames(page);

  const skippedTables = await page.evaluate(
    () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('.ProseMirror .tableWrapper > table'),
      ).filter((table) => !table.checkVisibility({ contentVisibilityAuto: true })).length,
  );
  expect(skippedTables).toBeGreaterThanOrEqual(10);

  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const PluginCtor = editor.state.plugins[0].constructor as new (spec: object) => never;
    editor.registerPlugin(new PluginCtor({}));
  });
  await twoFrames(page);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const layoutCount = async (): Promise<number> => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return metrics.find((m) => m.name === 'LayoutCount')?.value ?? Number.NaN;
  };

  const before = await layoutCount();
  await page.evaluate(
    (sel) =>
      new Promise<void>((resolve) => {
        const scrollEl = document.querySelector(sel) as HTMLElement;
        scrollEl.style.width = `${scrollEl.clientWidth - 240}px`;
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      }),
    SCROLL_SELECTOR,
  );
  const layouts = (await layoutCount()) - before;
  await cdp.detach();
  expect(layouts, `one width change ran ${layouts} layouts`).toBeLessThan(skippedTables / 2);

  const misplacedBars = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror .tableWrapper')).flatMap(
      (wrapper, index) => {
        const controls = Array.from(
          document.querySelectorAll<HTMLElement>('.ok-table-insert-controls'),
        )[index];
        const table = wrapper.getBoundingClientRect();
        const column = controls?.querySelector('.ok-table-insert-column')?.getBoundingClientRect();
        const row = controls?.querySelector('.ok-table-insert-row')?.getBoundingClientRect();
        if (!column || !row) return [`table ${index}: no insert bars`];
        const errors = {
          columnLeft: column.left - table.right,
          columnTop: column.top - table.top,
          columnHeight: column.height - table.height,
          rowLeft: row.left - table.left,
          rowTop: row.top - table.bottom,
          rowWidth: row.width - table.width,
        };
        return Object.entries(errors)
          .filter(([, delta]) => Math.abs(delta) > 1)
          .map(([edge, delta]) => `table ${index}: ${edge} off by ${delta}px`);
      },
    ),
  );
  expect(misplacedBars).toEqual([]);
});

const ACCORDION_TABLE_MARKDOWN = LONG_TABLE_MARKDOWN.replace(
  '| Metric | Count |',
  '<Accordion title="Metrics" defaultOpen>\n\n| Metric | Count |',
).replace('\n\n## Notes', '\n\n</Accordion>\n\n## Notes');

async function scrollIntoAccordionTable(
  page: Parameters<typeof test>[1]['page'],
): Promise<Awaited<ReturnType<typeof scrollAndReadFreeze>>> {
  await page.locator('.accordion table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const top = await page.evaluate((sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const table = document.querySelector('.ProseMirror .accordion .tableWrapper > table');
    if (!table) return Number.NaN;
    const offset = table.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
    return Math.round(scrollEl.scrollTop + offset + 200);
  }, SCROLL_SELECTOR);
  expect(top).not.toBeNaN();
  return scrollAndReadFreeze(page, top);
}

const headerTimelineKinds = (page: Parameters<typeof test>[1]['page']) =>
  page.evaluate(() => {
    const cell = (
      document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLTableRowElement
    ).cells[0];
    return cell.getAnimations().map((animation) => animation.timeline?.constructor.name ?? 'none');
  });

test('a table inside an accordion freezes on the compositor like any other', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([{ name: 'frozen-hdr-accordion', markdown: ACCORDION_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-accordion.md`);
  await waitForActiveProviderSynced(page);
  const state = await scrollIntoAccordionTable(page);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  expect(await headerTimelineKinds(page)).toEqual(['ViewTimeline', 'ViewTimeline']);
});

test('a table inside another scroll container still pins its header', async ({
  page,
  api,
  workerServer,
}) => {
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '.accordion { overflow: hidden !important; }';
      document.head.append(style);
    });
  });
  await api.seedDocs([{ name: 'frozen-hdr-nested-scroller', markdown: ACCORDION_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-nested-scroller.md`);
  await waitForActiveProviderSynced(page);
  const state = await scrollIntoAccordionTable(page);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  expect(await headerTimelineKinds(page)).not.toContain('ViewTimeline');
});

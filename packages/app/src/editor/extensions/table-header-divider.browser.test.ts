import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { assert, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { FrozenTableHeaders } from './frozen-table-headers';
import { sharedExtensions } from './shared';

const markdown = `# Width sample

| Region | Bin | Batch | Review stage | Next action | Scheduled by | Checked by | Reference |
| --- | --- | --- | --- | --- | --- | --- | --- |
${Array.from(
  { length: 8 },
  (_, index) =>
    `| Synthetic unit ${index + 1} in reservoir area | R1 | Group 1 | Queued | Check | Team | Group | A |`,
).join('\n')}
`;

async function readPaint(pane: HTMLElement) {
  const png = await page.screenshot({ element: pane, scale: 'css', save: false });
  const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    assert(context, 'The Chromium screenshot can be read');
    context.drawImage(bitmap, 0, 0);
    return context;
  } finally {
    bitmap.close();
  }
}

function paintedDividerWidth(
  paint: OffscreenCanvasRenderingContext2D,
  pane: DOMRect,
  cell: DOMRect,
) {
  const edge = Math.floor(cell.right - pane.left);
  const left = edge - 3;
  const top = Math.ceil(cell.top - pane.top) + 3;
  const rows = Math.floor(cell.bottom - pane.top) - 3 - top;
  const columns = 7;
  assert(rows > 0 && top >= 0 && top + rows <= paint.canvas.height);
  assert(left >= 0 && left + columns <= paint.canvas.width);
  const { data } = paint.getImageData(left, top, columns, rows);
  const contrastingRows = [0, 0, 0, 0, 0];
  const brightness = (pixel: number) => (data[pixel] + data[pixel + 1] + data[pixel + 2]) / 3;

  for (let row = 0; row < rows; row++) {
    const offset = row * columns * 4;
    const fill = Math.min(brightness(offset), brightness(offset + (columns - 1) * 4));
    for (let col = 1; col < columns - 1; col++) {
      if (fill - brightness(offset + col * 4) >= 8) {
        contrastingRows[col - 1] += 1;
      }
    }
  }

  return contrastingRows.filter((count) => count >= rows * 0.9).length;
}

test('keeps one visible divider between adjacent table headers as the editor width changes', async ({
  onTestFinished,
  signal,
}) => {
  await page.viewport(900, 560);
  signal.throwIfAborted();
  const pane = document.createElement('section');
  pane.dataset.editorPaneId = 'table-divider';
  pane.dataset.testid = 'editor-scroll-container';
  Object.assign(pane.style, {
    position: 'fixed',
    inset: '0 auto auto 0',
    width: '812px',
    height: '480px',
    paddingTop: '96px',
    overflowY: 'auto',
    backgroundColor: 'var(--background)',
  });
  const editorFrame = document.createElement('div');
  editorFrame.className = 'tiptap-editor';
  const host = document.createElement('div');
  editorFrame.append(host);
  pane.append(editorFrame);
  onTestFinished(() => pane.remove());
  document.body.append(pane);

  const manager = new MarkdownManager({ extensions: coreExtensions });
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, FrozenTableHeaders],
    content: manager.parse(markdown),
  });
  onTestFinished(() => editor.destroy());

  const bin = page.getByRole('table').getByText('Bin', { exact: true });
  await expect.element(bin).toBeVisible();
  await document.fonts.ready;
  const headerCell = bin.element().closest('th');
  assert(headerCell instanceof HTMLTableCellElement);
  const row = headerCell.parentElement;
  assert(row instanceof HTMLTableRowElement);
  const bodyRow = row.nextElementSibling;
  assert(bodyRow instanceof HTMLTableRowElement);
  const bodyCell = bodyRow.cells[headerCell.cellIndex];
  assert(bodyCell instanceof HTMLTableCellElement);

  const paneWidths = [813, 814, 815];
  const observed = [];
  let previousEdge = headerCell.getBoundingClientRect().right;
  for (const width of paneWidths) {
    signal.throwIfAborted();
    pane.style.width = `${width}px`;
    await expect.poll(() => headerCell.getBoundingClientRect().right).not.toBe(previousEdge);
    const paint = await readPaint(pane);
    const paneBox = pane.getBoundingClientRect();
    const headerBox = headerCell.getBoundingClientRect();
    const body = paintedDividerWidth(paint, paneBox, bodyCell.getBoundingClientRect());
    expect(body, `the body paints one divider at ${width}px`).toBe(1);
    observed.push({
      paneWidth: width,
      dividerWidth: paintedDividerWidth(paint, paneBox, headerBox),
    });
    previousEdge = headerBox.right;
  }

  expect(observed, 'the header paints one divider at each editor width').toEqual(
    paneWidths.map((paneWidth) => ({ paneWidth, dividerWidth: 1 })),
  );
});

test('paints the trailing dividers and right edge of a short body row under its headers', async ({
  onTestFinished,
  signal,
}) => {
  const initialWidth = window.innerWidth;
  const initialHeight = window.innerHeight;
  onTestFinished(() => page.viewport(initialWidth, initialHeight));
  await page.viewport(900, 560);
  signal.throwIfAborted();

  const pane = document.createElement('section');
  pane.className = 'tiptap-editor';
  pane.style.padding = '16px';
  pane.style.backgroundColor = 'var(--background)';
  const host = document.createElement('div');
  pane.append(host);
  document.body.append(pane);
  onTestFinished(() => pane.remove());

  const manager = new MarkdownManager({ extensions: coreExtensions });
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, FrozenTableHeaders],
    content: manager.parse(
      [
        '| Item | Description | Alpha | Beta | Gamma |',
        '| --- | --- | --- | --- | --- |',
        '| Explicit | Sample description | | | |',
        '| Short | Sample description |',
      ].join('\n'),
    ),
  });
  onTestFinished(() => editor.destroy());
  await expect.element(page.getByRole('cell', { name: 'Short', exact: true })).toBeVisible();
  await document.fonts.ready;

  const table = host.querySelector('table');
  assert(table);
  const [header, explicitRow, shortRow] = Array.from(table.rows);
  expect(header.cells.length).toBe(5);
  const paint = await readPaint(pane);
  const paneBox = pane.getBoundingClientRect();
  expect(editor.state.doc.child(0).child(2).childCount).toBe(2);

  function visibleTrailingEdges(row: HTMLTableRowElement) {
    const { top, height } = row.getBoundingClientRect();
    return [2, 3, 4].map((column) => {
      const { left, width } = header.cells[column].getBoundingClientRect();
      return paintedDividerWidth(paint, paneBox, new DOMRect(left, top, width, height)) > 0;
    });
  }

  expect(visibleTrailingEdges(explicitRow), 'explicit empty cells').toEqual([true, true, true]);
  expect(visibleTrailingEdges(shortRow), 'omitted trailing cells').toEqual([true, true, true]);
});

function horizontalStroke(
  paint: OffscreenCanvasRenderingContext2D,
  pane: DOMRect,
  track: DOMRect,
  bottom: number,
) {
  const left = Math.ceil(track.left - pane.left) + 5;
  const width = Math.floor(track.right - pane.left) - 5 - left;
  const top = Math.round(bottom - pane.top) - 5;
  assert(width > 0 && left >= 0 && left + width <= paint.canvas.width);
  assert(top >= 0 && top + 11 <= paint.canvas.height);
  const { data } = paint.getImageData(left, top, width, 11);
  const offset = (x: number, y: number) => (y * width + x) * 4;
  function contrast(a: number, b: number) {
    return Math.max(
      Math.abs(data[a] - data[b]),
      Math.abs(data[a + 1] - data[b + 1]),
      Math.abs(data[a + 2] - data[b + 2]),
    );
  }
  return [3, 4, 5, 6, 7].map((y) => {
    let painted = 0;
    for (let x = 0; x < width; x++) {
      const pixel = offset(x, y);
      if (contrast(pixel, offset(x, 0)) >= 8 && contrast(pixel, offset(x, 10)) >= 8) painted++;
    }
    return painted / width;
  });
}

test('paints continuous horizontal edges through the header columns of short body rows', async ({
  onTestFinished,
  signal,
}) => {
  const initialWidth = window.innerWidth;
  const initialHeight = window.innerHeight;
  onTestFinished(() => page.viewport(initialWidth, initialHeight));
  await page.viewport(1000, 850);
  signal.throwIfAborted();

  const pane = document.createElement('section');
  pane.dataset.testid = 'editor-scroll-container';
  pane.style.padding = '16px';
  pane.style.backgroundColor = 'var(--background)';
  const frame = pane.appendChild(document.createElement('div'));
  frame.className = 'tiptap-editor';
  const host = frame.appendChild(document.createElement('div'));
  document.body.append(pane);
  onTestFinished(() => pane.remove());

  const rows = [
    ['Item', 'Description', 'Alpha', 'Beta', 'Gamma'],
    ['---', '---', '---', '---', '---'],
    ['Long', 'Six authored cells', 'A', 'B', 'C', 'Beyond'],
    ['Two', 'First short row'],
    ['Four', 'Mixed row', 'G', 'H'],
    ['Pair', 'Next short row'],
    ['Final', 'Last short row'],
  ];
  function markdownTable(explicit: boolean) {
    return rows
      .map((row) => {
        const cells = [...row];
        while (explicit && cells.length < 5) cells.push('');
        return `| ${cells.join(' | ')} |`;
      })
      .join('\n');
  }
  const manager = new MarkdownManager({ extensions: coreExtensions });
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, FrozenTableHeaders],
    content: manager.parse([markdownTable(true), 'Short rows', markdownTable(false)].join('\n\n')),
  });
  onTestFinished(() => editor.destroy());
  await expect.element(page.getByText('Short rows', { exact: true })).toBeVisible();
  await document.fonts.ready;
  const tables = host.querySelectorAll('table');
  expect(tables).toHaveLength(2);
  const shapes: number[][] = [];
  editor.state.doc.forEach((node) => {
    if (node.type.name === 'table') shapes.push(node.content.content.map((row) => row.childCount));
  });
  expect(shapes).toEqual([
    [5, 6, 5, 5, 5, 5],
    [5, 6, 2, 4, 2, 2],
  ]);

  const paint = await readPaint(pane);
  const paneBox = pane.getBoundingClientRect();
  function edges(table: HTMLTableElement) {
    const [header, long, ...body] = Array.from(table.rows);
    const tracks = [...Array.from(header.cells), long.cells[5]].map((cell) =>
      cell.getBoundingClientRect(),
    );
    return [long, ...body].map((row) => {
      const bottom = row.getBoundingClientRect().bottom;
      const scans = tracks.map((track) => horizontalStroke(paint, paneBox, track, bottom));
      const authored = scans[0];
      expect([...authored].sort()).toEqual([0, 0, 0, 0, 1]);
      expect(scans[5], 'sixth track is bordered only at the authored sixth cell').toEqual(
        row === long ? authored : [0, 0, 0, 0, 0],
      );
      return scans.slice(2, 5).map((scan) => scan.every((fraction, y) => fraction === authored[y]));
    });
  }
  const explicit = edges(tables[0]);
  expect(explicit, 'explicit empty cells have a continuous edge').toEqual([
    [true, true, true],
    [true, true, true],
    [true, true, true],
    [true, true, true],
    [true, true, true],
  ]);
  expect(
    edges(tables[1]),
    'long-to-short, two-to-four, four-to-two, short-to-short and final bottom',
  ).toEqual(explicit);
});

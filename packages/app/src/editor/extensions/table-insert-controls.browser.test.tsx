import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './shared';

const browserVisibility = await vi.hoisted(async () => {
  const { afterAll } = await import('vitest');
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility');
  const restore = () => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(Element.prototype, 'checkVisibility');
    } else {
      Object.defineProperty(Element.prototype, 'checkVisibility', descriptor);
    }
  };
  afterAll(restore);
  Reflect.deleteProperty(Element.prototype, 'checkVisibility');
  return { descriptor, restore, absentAtImport: !('checkVisibility' in Element.prototype) };
});

vi.mock('@/lib/brain-listing', async () => {
  const { listingOf } = await import('@/lib/brain-listing.test-helper');
  return { listBrainEntries: vi.fn(async () => listingOf([])) };
});

const FOLLOWING = 'This paragraph follows the collapsed table. '.repeat(40);
const MARKDOWN = [
  '<Accordion title="Metrics">',
  '',
  '| Name | Count |',
  '| --- | --- |',
  '| Alpha | one |',
  '',
  '</Accordion>',
  '',
  '## Manage a workspace',
  '',
  FOLLOWING,
].join('\n');

const OPEN_ACCORDION_MARKDOWN = [
  '<Accordion title="Lagoon equipment" defaultOpen={true}>',
  '',
  '| Equipment | Count |',
  '| --- | ---: |',
  '| Canoe | 2 |',
  '| Net | 4 |',
  '',
  '</Accordion>',
].join('\n');

function TableEditor({
  onReady,
  source = MARKDOWN,
}: {
  onReady: (editor: Editor) => void;
  source?: string;
}) {
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const editor = useEditor({
    extensions: sharedExtensions,
    immediatelyRender: true,
    content: markdown.parse(source) as object,
    onCreate: ({ editor }) => onReady(editor),
  });
  return (
    <div style={{ position: 'relative', width: 700 }}>
      <EditorContent editor={editor} />
    </div>
  );
}

async function mountTableEditor(source: string): Promise<Editor> {
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <TableEditor
      source={source}
      onReady={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  if (!mounted) throw new Error('The editor did not mount');
  return mounted;
}

test('keeps visible table insertion working without Element.checkVisibility', async () => {
  let view: ReturnType<typeof renderWithI18n> | undefined;
  onTestFinished(() => {
    try {
      view?.unmount();
    } finally {
      browserVisibility.restore();
    }
  });
  Reflect.deleteProperty(Element.prototype, 'checkVisibility');
  expect(browserVisibility.absentAtImport).toBe(true);
  expect('checkVisibility' in document.createElement('div')).toBe(false);
  await page.viewport(1000, 800);
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  let mounted: Editor | undefined;
  view = renderWithI18n(
    <TableEditor
      onReady={(editor) => {
        mounted = editor;
      }}
    />,
  );
  await expect.poll(() => mounted).toBeDefined();
  if (!mounted) throw new Error('The editor did not mount');
  const editor = mounted;
  expect(editor.isEditable).toBe(true);
  const wrapper = editor.view.dom.querySelector<HTMLElement>('.tableWrapper');
  const accordion = editor.view.dom.querySelector('details');
  if (!wrapper || !accordion) throw new Error('The accordion table did not render');
  const summary = accordion.querySelector('summary');
  const cell = wrapper.querySelector('td');
  if (!summary || !cell) throw new Error('The accordion table content did not render');
  await userEvent.click(summary, {
    position: {
      x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
      y: summary.getBoundingClientRect().height / 2,
    },
  });
  await expect.poll(() => accordion.open).toBe(true);
  await expect
    .poll(() => {
      const rect = cell.getBoundingClientRect();
      return document
        .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        ?.closest('table');
    })
    .toBe(cell.closest('table'));
  const rowBar = page.getByRole('button', { name: 'Add row', exact: true, includeHidden: true });
  const colBar = page.getByRole('button', { name: 'Add column', exact: true, includeHidden: true });
  await expect.poll(() => rowBar.element().getClientRects().length).toBeGreaterThan(0);
  await expect.poll(() => colBar.element().getClientRects().length).toBeGreaterThan(0);
  const before = markdown.serialize(editor.getJSON());
  const rowsBefore = editor.view.dom.querySelectorAll('tr').length;
  await rowBar.click();
  expect(editor.view.dom.querySelectorAll('tr')).toHaveLength(rowsBefore + 1);
  expect(markdown.serialize(editor.getJSON())).not.toBe(before);
  const columnsBefore = editor.view.dom.querySelector('tr')?.children.length;
  if (columnsBefore === undefined) throw new Error('The table row did not render');
  await colBar.click();
  for (const row of editor.view.dom.querySelectorAll('tr')) {
    expect(row.children).toHaveLength(columnsBefore + 1);
  }

  const toggle = () =>
    userEvent.click(summary, {
      position: {
        x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
        y: summary.getBoundingClientRect().height / 2,
      },
    });
  const rowElement = rowBar.element();
  const colElement = colBar.element();
  if (!(rowElement instanceof HTMLButtonElement) || !(colElement instanceof HTMLButtonElement)) {
    throw new Error('The table insertion buttons did not render');
  }
  const barHeight = rowElement.getBoundingClientRect().height;
  const beforeCollapse = markdown.serialize(editor.getJSON());
  await toggle();
  await expect.poll(() => accordion.open).toBe(false);
  await expect.poll(() => rowElement.getClientRects().length).toBe(0);
  await expect.poll(() => colElement.getClientRects().length).toBe(0);
  const collapsedWrapper = editor.view.dom.querySelector<HTMLElement>('.tableWrapper');
  if (!collapsedWrapper) throw new Error('The accordion table did not render');
  const table = collapsedWrapper.getBoundingClientRect();
  const point = { x: table.left + table.width / 2, y: table.bottom + barHeight / 2 };
  const following = page.getByText(FOLLOWING.trim(), { exact: true });
  const paragraph = following.element().getBoundingClientRect();
  expect(point.y).toBeGreaterThan(paragraph.top);
  expect(point.y).toBeLessThan(paragraph.bottom);
  const position = { x: point.x - paragraph.left, y: point.y - paragraph.top };
  await following.hover({ position, force: true });
  expect(
    document
      .elementFromPoint(paragraph.left + position.x, paragraph.top + position.y)
      ?.closest('button'),
  ).toBeNull();
  await following.click({ position, force: true });
  expect(markdown.serialize(editor.getJSON())).toBe(beforeCollapse);
  for (const control of [rowElement, colElement]) {
    const beforeActivation = markdown.serialize(editor.getJSON());
    control.click();
    expect(markdown.serialize(editor.getJSON())).toBe(beforeActivation);
  }

  await toggle();
  await expect.poll(() => accordion.open).toBe(true);
  await expect.poll(() => rowBar.element().getClientRects().length).toBeGreaterThan(0);
  await expect.poll(() => colBar.element().getClientRects().length).toBeGreaterThan(0);
  const rowsAfterReopening = editor.view.dom.querySelectorAll('tr').length;
  await rowBar.click();
  expect(editor.view.dom.querySelectorAll('tr')).toHaveLength(rowsAfterReopening + 1);
});

test('PRD-9141 keeps hidden table controls off following text and restores row insertion on opening', async () => {
  browserVisibility.restore();
  expect(Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility')).toEqual(
    browserVisibility.descriptor,
  );
  await page.viewport(1000, 800);
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const editor = await mountTableEditor(MARKDOWN);
  const wrapper = editor.view.dom.querySelector<HTMLElement>('.tableWrapper');
  const accordion = editor.view.dom.querySelector('details');
  if (!wrapper || !accordion) throw new Error('The accordion table did not render');
  const summary = accordion.querySelector('summary');
  if (!summary) throw new Error('The accordion summary did not render');
  const toggle = () =>
    userEvent.click(summary, {
      position: {
        x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
        y: summary.getBoundingClientRect().height / 2,
      },
    });
  await toggle();
  await expect.poll(() => accordion.open).toBe(true);
  const rowBar = page.getByRole('button', { name: 'Add row', exact: true });
  const colBar = page.getByRole('button', { name: 'Add column', exact: true });
  await expect.element(rowBar).toBeVisible();
  await expect.element(colBar).toBeVisible();
  const rowElement = rowBar.element();
  const colElement = colBar.element();
  if (!(rowElement instanceof HTMLButtonElement) || !(colElement instanceof HTMLButtonElement)) {
    throw new Error('The table insertion buttons did not render');
  }
  expect(
    wrapper.checkVisibility({
      contentVisibilityAuto: true,
      visibilityProperty: true,
      opacityProperty: true,
    }),
  ).toBe(true);
  await expect
    .poll(() => rowBar.element().getBoundingClientRect().top)
    .toBe(wrapper.getBoundingClientRect().bottom);
  const barHeight = rowBar.element().getBoundingClientRect().height;
  const before = markdown.serialize(editor.getJSON());

  accordion.open = false;
  expect({
    open: accordion.open,
    tableRendered: wrapper.checkVisibility({
      contentVisibilityAuto: true,
      visibilityProperty: true,
      opacityProperty: true,
    }),
    rowRendered: rowElement.checkVisibility(),
    columnRendered: colElement.checkVisibility(),
  }).toEqual({ open: false, tableRendered: false, rowRendered: true, columnRendered: true });
  for (const control of [rowElement, colElement]) {
    const beforeImmediateActivation = markdown.serialize(editor.getJSON());
    control.click();
    expect.soft(markdown.serialize(editor.getJSON())).toBe(beforeImmediateActivation);
  }
  accordion.open = true;

  await toggle();
  await expect.poll(() => accordion.open).toBe(false);
  await expect
    .poll(() => [rowElement.checkVisibility(), colElement.checkVisibility()])
    .toEqual([false, false]);
  const table = wrapper.getBoundingClientRect();
  const point = { x: table.left + table.width / 2, y: table.bottom + barHeight / 2 };
  const following = page.getByText(FOLLOWING.trim(), { exact: true });
  const paragraph = following.element().getBoundingClientRect();
  expect(point.y).toBeGreaterThan(paragraph.top);
  expect(point.y).toBeLessThan(paragraph.bottom);
  const position = { x: point.x - paragraph.left, y: point.y - paragraph.top };
  await following.hover({ position, force: true });

  expect(
    wrapper.checkVisibility({
      contentVisibilityAuto: true,
      visibilityProperty: true,
      opacityProperty: true,
    }),
  ).toBe(false);
  expect.soft(rowElement.checkVisibility()).toBe(false);
  expect.soft(colElement.checkVisibility()).toBe(false);
  const hoveredParagraph = following.element().getBoundingClientRect();
  expect
    .soft(
      document
        .elementFromPoint(hoveredParagraph.left + position.x, hoveredParagraph.top + position.y)
        ?.closest('button'),
    )
    .toBeNull();
  await following.click({ position, force: true });
  expect.soft(markdown.serialize(editor.getJSON())).toBe(before);

  for (const control of [rowElement, colElement]) {
    const beforeActivation = markdown.serialize(editor.getJSON());
    control.click();
    expect.soft(markdown.serialize(editor.getJSON())).toBe(beforeActivation);
  }

  await toggle();
  await expect.poll(() => accordion.open).toBe(true);
  await expect.element(rowBar).toBeVisible();
  await expect.element(colBar).toBeVisible();
  const rowsBefore = editor.view.dom.querySelectorAll('tr').length;
  await rowBar.click();
  expect(editor.view.dom.querySelectorAll('tr')).toHaveLength(rowsBefore + 1);
});

test('adding and removing the only table keeps the insertion controls in sync', async () => {
  browserVisibility.restore();
  await page.viewport(1000, 800);
  const editor = await mountTableEditor('Notes');
  const buttons = page.getByRole('button', { name: 'Add row', exact: true, includeHidden: true });
  for (const text of ['one', 'two']) {
    editor.commands.insertContent(text);
    expect(buttons.elements()).toHaveLength(0);
    expect(editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true })).toBe(true);
    const wrapper = editor.view.dom.querySelector<HTMLElement>(':scope > .tableWrapper');
    if (!wrapper) throw new Error('The table did not mount');
    wrapper.style.width = '800px';
    await expect
      .poll(() => Number.parseFloat(wrapper.style.getPropertyValue('--ok-table-margin')))
      .toBeLessThan(0);
    await expect.element(buttons).toBeVisible();

    editor.setEditable(false);
    await expect.poll(() => buttons.elements()).toHaveLength(0);
    editor.setEditable(true);
    await expect.element(buttons).toBeVisible();
    expect(buttons.elements()).toHaveLength(1);
    await buttons.click();
    expect(editor.view.dom.querySelectorAll('tr')).toHaveLength(3);
    expect(editor.commands.deleteTable()).toBe(true);
    await expect.poll(() => buttons.elements()).toHaveLength(0);
  }
});

test('PRD-12237 shows insertion controls for a table in an open accordion before any edit', async () => {
  browserVisibility.restore();
  await page.viewport(1000, 800);
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const editor = await mountTableEditor(OPEN_ACCORDION_MARKDOWN);
  const before = markdown.serialize(editor.getJSON());
  await expect.poll(() => editor.view.dom.querySelector('details')?.open).toBe(true);
  await expect.poll(() => editor.view.dom.querySelector('.tableWrapper')).not.toBeNull();

  const rowBar = page.getByRole('button', { name: 'Add row', exact: true });
  const colBar = page.getByRole('button', { name: 'Add column', exact: true });
  await expect.element(rowBar).toBeVisible();
  await expect.element(colBar).toBeVisible();
  expect(
    page.getByRole('button', { name: 'Add row', exact: true, includeHidden: true }).elements(),
  ).toHaveLength(1);
  expect(markdown.serialize(editor.getJSON())).toBe(before);

  const rowsBefore = editor.view.dom.querySelectorAll('tr').length;
  await rowBar.click();
  expect(editor.view.dom.querySelectorAll('tr')).toHaveLength(rowsBefore + 1);
  const columnsBefore = editor.view.dom.querySelector('tr')?.children.length;
  if (columnsBefore === undefined) throw new Error('The table row did not render');
  await colBar.click();
  for (const row of editor.view.dom.querySelectorAll('tr')) {
    expect(row.children).toHaveLength(columnsBefore + 1);
  }
});

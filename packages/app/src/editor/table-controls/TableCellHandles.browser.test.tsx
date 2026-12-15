import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { TableCellHandles } from './TableCellHandles';

vi.mock('@/lib/brain-listing', async () => {
  const { listingOf } = await import('@/lib/brain-listing.test-helper');
  return { listBrainEntries: vi.fn(async () => listingOf([])) };
});

const SOURCE = [
  '<Accordion title="Control checklist" defaultOpen={true}>',
  '',
  '| Item | State |',
  '| --- | --- |',
  '| Lights | Ready |',
  '',
  '</Accordion>',
  '',
  'A paragraph after the checklist.',
].join('\n');

function TableEditor({
  onReady,
  source = SOURCE,
}: {
  onReady: (editor: Editor) => void;
  source?: string;
}) {
  const editor = useEditor({
    extensions: sharedExtensions,
    immediatelyRender: true,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(source) as object,
    onCreate: ({ editor }) => onReady(editor),
  });
  return (
    <div className="tiptap-editor" style={{ position: 'relative', width: 700 }}>
      <EditorContent editor={editor} />
      {editor && <TableCellHandles editor={editor} />}
    </div>
  );
}

function shown(element: Element): boolean {
  return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

test('closing an Accordion hides the row and column options of the selected cell in its table, and opening it shows them again', async () => {
  let mounted: Editor | undefined;
  const view = renderWithI18n(<TableEditor onReady={(editor) => (mounted = editor)} />);
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  const accordion = await vi.waitFor(() => {
    const details = editor.view.dom.querySelector('details');
    expect(details?.open).toBe(true);
    return details as HTMLDetailsElement;
  });
  const ready = Array.from(editor.view.dom.querySelectorAll('td')).find(
    (cell) => cell.textContent === 'Ready',
  );
  if (!ready) throw new Error('The table did not render');
  await userEvent.click(ready);
  const rowOptions = page.getByRole('button', { name: 'Row options', includeHidden: true });
  const columnOptions = page.getByRole('button', { name: 'Column options', includeHidden: true });
  await expect.poll(() => shown(rowOptions.element())).toBe(true);
  await expect.poll(() => shown(columnOptions.element())).toBe(true);

  const summary = accordion.querySelector('summary') as HTMLElement;
  const toggle = () =>
    userEvent.click(summary, {
      position: {
        x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
        y: summary.getBoundingClientRect().height / 2,
      },
    });
  await toggle();
  await expect.poll(() => accordion.open).toBe(false);
  await expect.poll(() => shown(rowOptions.element())).toBe(false);
  await expect.poll(() => shown(columnOptions.element())).toBe(false);
  const handle = rowOptions.element().getBoundingClientRect();
  expect(
    document
      .elementFromPoint(handle.left + handle.width / 2, handle.top + handle.height / 2)
      ?.closest('[data-testid="table-cell-handle"]') ?? null,
  ).toBeNull();

  await toggle();
  await expect.poll(() => accordion.open).toBe(true);
  await expect.poll(() => shown(rowOptions.element())).toBe(true);
  await expect.poll(() => shown(columnOptions.element())).toBe(true);
});

test('reopening an Accordion shows table handles without a hidden-anchor retry', async () => {
  let mounted: Editor | undefined;
  const view = renderWithI18n(<TableEditor onReady={(editor) => (mounted = editor)} />);
  onTestFinished(() => {
    view.unmount();
    vi.useRealTimers();
  });
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  const accordion = editor.view.dom.querySelector('details') as HTMLDetailsElement;
  const ready = Array.from(editor.view.dom.querySelectorAll('td')).find(
    (cell) => cell.textContent === 'Ready',
  );
  if (!ready) throw new Error('The table did not render');
  await userEvent.click(ready);
  const rowOptions = page.getByRole('button', { name: 'Row options', includeHidden: true });
  const columnOptions = page.getByRole('button', { name: 'Column options', includeHidden: true });
  await expect.poll(() => shown(rowOptions.element()) && shown(columnOptions.element())).toBe(true);

  const summary = accordion.querySelector('summary') as HTMLElement;
  const toggle = () =>
    userEvent.click(summary, {
      position: {
        x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
        y: summary.getBoundingClientRect().height / 2,
      },
    });
  const waitForToggle = (open: boolean) =>
    new Promise<void>((resolve) => {
      const onToggle = () => {
        if (accordion.open !== open) return;
        accordion.removeEventListener('toggle', onToggle);
        resolve();
      };
      accordion.addEventListener('toggle', onToggle);
    });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const closed = waitForToggle(false);
  await toggle();
  await closed;
  await nextAnimationFrame();
  expect(shown(rowOptions.element())).toBe(false);
  expect(shown(columnOptions.element())).toBe(false);

  const reopened = waitForToggle(true);
  await toggle();
  await reopened;
  await Promise.resolve();
  expect(shown(rowOptions.element())).toBe(true);
  expect(shown(columnOptions.element())).toBe(true);
});

test('reopening an outer disclosure shows handles for a nested table without a hidden-anchor retry', async () => {
  const source = [
    '<Accordion title="Outer" defaultOpen={true}>',
    '',
    '<Callout type="note" title="Inner" collapsible defaultOpen={true}>',
    '',
    '| Item | State |',
    '| --- | --- |',
    '| Lights | Ready |',
    '',
    '</Callout>',
    '',
    '</Accordion>',
  ].join('\n');
  let mounted: Editor | undefined;
  const view = renderWithI18n(
    <TableEditor onReady={(editor) => (mounted = editor)} source={source} />,
  );
  onTestFinished(() => {
    view.unmount();
    vi.useRealTimers();
  });
  await expect.poll(() => mounted).toBeDefined();
  const editor = mounted as Editor;
  const disclosures = Array.from(
    editor.view.dom.querySelectorAll('details'),
  ) as HTMLDetailsElement[];
  const outer = disclosures[0];
  const ready = Array.from(editor.view.dom.querySelectorAll('td')).find(
    (cell) => cell.textContent === 'Ready',
  );
  if (!outer || !ready) throw new Error('The nested table did not render');
  await userEvent.click(ready);
  const rowOptions = page.getByRole('button', { name: 'Row options', includeHidden: true });
  const columnOptions = page.getByRole('button', { name: 'Column options', includeHidden: true });
  await expect.poll(() => shown(rowOptions.element()) && shown(columnOptions.element())).toBe(true);

  const summary = outer.querySelector('summary') as HTMLElement;
  const toggle = () =>
    userEvent.click(summary, {
      position: {
        x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
        y: summary.getBoundingClientRect().height / 2,
      },
    });
  const waitForToggle = (open: boolean) =>
    new Promise<void>((resolve) => {
      const onToggle = () => {
        if (outer.open !== open) return;
        outer.removeEventListener('toggle', onToggle);
        resolve();
      };
      outer.addEventListener('toggle', onToggle);
    });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const closed = waitForToggle(false);
  await toggle();
  await closed;
  expect(shown(rowOptions.element())).toBe(false);
  expect(shown(columnOptions.element())).toBe(false);

  const reopened = waitForToggle(true);
  await toggle();
  await reopened;
  await Promise.resolve();
  expect(shown(rowOptions.element())).toBe(true);
  expect(shown(columnOptions.element())).toBe(true);
});

import { EditorView as SourceView } from '@codemirror/view';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, expect, test, vi } from 'vitest';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { EditorDocumentActivityProvider } from '@/editor/document-activity-context';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type HeldHeading, useActiveHeading } from './useActiveHeading';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

const DOC_NAME = 'active-heading-doc';
const manager = new MarkdownManager({ extensions: coreExtensions });

let editor: Editor | null = null;
const strays: HTMLElement[] = [];

afterEach(() => {
  cleanup();
  for (const stray of strays.splice(0)) stray.remove();
  if (editor) {
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    editor = null;
  }
});

function lines(label: string, count: number): string[] {
  return Array.from({ length: count }, (_, line) => `${label}, line ${line + 1}.`);
}

function section(heading: string, count: number): string {
  return [heading, ...lines(heading.replace(/^#+ /, ''), count)].join('\n\n');
}

async function openDocument(
  markdown: string,
): Promise<{ scroller: HTMLElement; rows: HeadingEntry[] }> {
  const opened = new Editor({ extensions: sharedExtensions, content: manager.parse(markdown) });
  editor = opened;
  const view = renderWithI18n(
    <EditorDocumentActivityProvider active documentPath={DOC_NAME}>
      <div data-testid="editor-scroll-container" className="fixed inset-0 overflow-y-auto">
        <EditorContent editor={opened} />
      </div>
    </EditorDocumentActivityProvider>,
  );
  await waitFor(() => expect(getEditorView(opened)?.dom.isConnected).toBe(true));
  registerEditor(DOC_NAME, opened);
  return {
    scroller: view.getByTestId('editor-scroll-container'),
    rows: extractHeadings(markdown),
  };
}

function heading(scroller: HTMLElement, id: string): HTMLElement {
  const element = scroller.querySelector<HTMLElement>(`[id="${id}"]`);
  if (!element) throw new Error(`no heading with id ${id}`);
  return element;
}

async function settle(scroller: HTMLElement, place: () => void): Promise<void> {
  let previous = Number.NaN;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    place();
    await frames(2);
    if (scroller.scrollTop === previous) return;
    previous = scroller.scrollTop;
  }
  throw new Error('the document kept moving');
}

function placeHeading(scroller: HTMLElement, id: string, top: number): Promise<void> {
  return settle(scroller, () => {
    scroller.scrollTop += heading(scroller, id).getBoundingClientRect().top - top;
  });
}

function scrollToEnd(scroller: HTMLElement): Promise<void> {
  return settle(scroller, () => {
    scroller.scrollTop = scroller.scrollHeight;
  });
}

function scrollAsReader(target: HTMLElement, by: number): void {
  target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: by }));
  target.scrollTop += by;
}

function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left === 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(count);
  });
}

const THREE_SECTIONS = [
  section('# Alpha', 60),
  section('## Beta', 60),
  section('## Gamma', 60),
].join('\n\n');
const SHORT_LAST_SECTION = [
  section('# Alpha', 60),
  section('## Beta', 60),
  section('## Gamma', 2),
].join('\n\n');

test('marks the first heading in the top half of the window', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'beta', 40);

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('beta'));
});

test('marks the heading the reader last scrolled past when none is in the top half', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'beta', -200);

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('beta'));
});

test('marks the first heading while the reader is above every heading', async () => {
  const { rows } = await openDocument([...lines('Introduction', 60), THREE_SECTIONS].join('\n\n'));

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('alpha'));
});

test('marks nothing in a document without headings', async () => {
  const { rows } = await openDocument('Just a paragraph.');

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  expect(rows).toEqual([]);
  expect(result.current).toBeUndefined();
});

test('follows the reader as the document scrolls', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'alpha', 40);
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));
  await waitFor(() => expect(result.current).toBe('alpha'));

  await placeHeading(scroller, 'gamma', 40);

  await waitFor(() => expect(result.current).toBe('gamma'));
});

test('tracks unchanged rows while a heading edit has not reached the outline', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'alpha', 40);
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));
  await waitFor(() => expect(result.current).toBe('alpha'));

  if (!editor) throw new Error('expected a registered editor');
  editor.commands.setContent(manager.parse(THREE_SECTIONS.replace('## Beta', '## Renamed')));
  await placeHeading(scroller, 'gamma', 40);
  await waitFor(() => expect(result.current).toBe('gamma'));
});

test('keeps the current row until the outline catches up with a removed duplicate', async () => {
  const { scroller, rows } = await openDocument(`## Beta\n\n${THREE_SECTIONS}`);
  await placeHeading(scroller, 'beta-1', 40);
  const { result, rerender } = renderHook(
    (headings) => useActiveHeading(headings, { documentPath: DOC_NAME }),
    { initialProps: rows },
  );
  await waitFor(() => expect(result.current).toBe('beta-1'));

  if (!editor) throw new Error('expected a registered editor');
  editor.commands.setContent(manager.parse(THREE_SECTIONS));
  await placeHeading(scroller, 'beta', 40);
  await act(async () => {
    scroller.dispatchEvent(new Event('scroll'));
    await frames(2);
  });
  expect(result.current).toBe('beta-1');
  rerender([...rows]);
  expect(result.current).toBe('beta-1');

  rerender(extractHeadings(THREE_SECTIONS));
  await waitFor(() => expect(result.current).toBe('beta'));
  editor.commands.setContent(manager.parse(`An edit above the headings.\n\n${THREE_SECTIONS}`));
  await placeHeading(scroller, 'gamma', 40);
  await waitFor(() => expect(result.current).toBe('gamma'));
});

test('a heading with the same name elsewhere on the page does not take the mark', async () => {
  const stray = document.createElement('h2');
  stray.id = 'beta';
  stray.hidden = true;
  stray.textContent = 'Beta';
  document.body.prepend(stray);
  strays.push(stray);
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'gamma', 40);

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('gamma'));
});

test('a heading inside a tab that is not showing does not take the mark', async () => {
  const { scroller, rows } = await openDocument(
    [
      section('# Alpha', 5),
      '<Tabs id="choices">\n<Tab label="One" id="one">\n\n## One heading\n\nOne content.\n\n</Tab>\n<Tab label="Two" id="two">\n\n## Two heading\n\nTwo content.\n\n</Tab>\n</Tabs>',
      section('## After tabs', 60),
    ].join('\n\n'),
  );
  expect(rows.map((row) => row.slug)).toEqual([
    'alpha',
    'one-heading',
    'two-heading',
    'after-tabs',
  ]);
  await waitFor(() =>
    expect(
      [heading(scroller, 'one-heading'), heading(scroller, 'two-heading')].filter(
        (element) => !element.checkVisibility(),
      ),
    ).toHaveLength(1),
  );
  await placeHeading(scroller, 'after-tabs', 40);

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('after-tabs'));
});

test('a heading whose outline name differs from its id is read at its outline position', async () => {
  const { scroller, rows } = await openDocument(
    [
      section('# Alpha', 60),
      section('## See [the docs](https://example.com/docs)', 60),
      section('## Gamma', 60),
    ].join('\n\n'),
  );
  expect(rows[1]?.slug).toBe('see-the-docs-https-example-com-docs');
  await placeHeading(scroller, 'see-the-docs', 40);

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('see-the-docs-https-example-com-docs'));
});

test('an outline row the editor does not show as a heading never takes the mark', async () => {
  const { scroller, rows } = await openDocument(
    [section('# Alpha', 60), '$$\n# Inside\n$$', section('## Beta', 60)].join('\n\n'),
  );
  expect(rows.map((row) => row.slug)).toEqual(['alpha', 'inside', 'beta']);
  await placeHeading(scroller, 'beta', 40);

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));

  await waitFor(() => expect(result.current).toBe('beta'));
});

test('pasting a copy of two headings below the reader preserves the first visible heading', async ({
  signal,
}) => {
  const pair = '# Alpha\n\n## Beta\n\n';
  const tail = section('## Gamma', 60);
  const { scroller, rows } = await openDocument(pair + tail);
  await placeHeading(scroller, 'beta', 10);
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));
  await waitFor(() => expect(result.current).toBe('beta'));
  if (!editor) throw new Error('expected a registered editor');
  editor.commands.setContent(manager.parse(pair + pair + tail));
  await placeHeading(scroller, 'beta', 10);
  scroller.dispatchEvent(new Event('scroll'));
  await framesPassed(signal);
  expect(result.current).toBe('beta');
});

test('follows the original in source mode while the outline is missing a new duplicate', async ({
  signal,
}) => {
  const markdown = `# Alpha\n\n${section('## Beta', 60)}`;
  const rows = extractHeadings(markdown);
  const source = new SourceView({ doc: markdown, parent: document.body });
  source.dom.style.cssText = 'position:fixed;inset:0';
  source.scrollDOM.style.cssText = 'height:300px;overflow:auto';
  registerFullPageCmView(DOC_NAME, source, 'sourceEditor');
  try {
    const { result } = renderHook(() =>
      useActiveHeading(rows, { documentPath: DOC_NAME, isSourceMode: true }),
    );
    await waitFor(() => expect(result.current).toBe('alpha'));
    source.dispatch({ changes: { from: 0, insert: '# Alpha\n\n' } });
    const original = source.state.doc.line(3).from;
    await framesPassed(signal);
    await settle(source.scrollDOM, () => {
      source.scrollDOM.scrollTop += source.documentTop + source.lineBlockAt(original).top - 5;
    });
    source.scrollDOM.dispatchEvent(new Event('scroll'));
    await framesPassed(signal);
    expect(source.documentTop + source.lineBlockAt(0).top).toBeLessThan(0);
    expect(result.current).toBe('alpha');
  } finally {
    unregisterFullPageCmView(DOC_NAME, source);
    source.destroy();
  }
});

test('uses the visual editor in visual mode even while a source view is registered', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  const sourceView = {
    state: { doc: { toString: () => '' } },
    documentTop: 0,
    lineBlockAt: () => ({ top: 0 }),
  } as unknown as SourceView;
  registerFullPageCmView(DOC_NAME, sourceView, 'sourceEditor');
  try {
    await placeHeading(scroller, 'gamma', 40);

    const { result } = renderHook(() =>
      useActiveHeading(rows, { isSourceMode: false, documentPath: DOC_NAME }),
    );

    await waitFor(() => expect(result.current).toBe('gamma'));
  } finally {
    unregisterFullPageCmView(DOC_NAME, sourceView);
  }
});

test('keeps a clicked heading marked when the end of the document keeps it low on the screen', async () => {
  const { scroller, rows } = await openDocument(SHORT_LAST_SECTION);
  await scrollToEnd(scroller);
  const held: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };

  const reading = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME }));
  const clicked = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME, held }));

  await waitFor(() => expect(reading.result.current).toBe('beta'));
  expect(clicked.result.current).toBe('gamma');
});

test('hands the mark back once the reader scrolls the document', async () => {
  const { scroller, rows } = await openDocument(SHORT_LAST_SECTION);
  await scrollToEnd(scroller);
  const held: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME, held }));
  await waitFor(() => expect(result.current).toBe('gamma'));

  scrollAsReader(scroller, -40);

  await waitFor(() => expect(result.current).toBe('beta'));
});

test('keeps the mark while the reader scrolls something other than the document', async () => {
  const { scroller, rows } = await openDocument(SHORT_LAST_SECTION);
  await scrollToEnd(scroller);
  const list = document.createElement('div');
  list.className = 'fixed top-0 right-0 h-20 w-20 overflow-y-auto';
  list.append(Object.assign(document.createElement('div'), { className: 'h-96' }));
  document.body.append(list);
  strays.push(list);
  const held: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME, held }));
  await waitFor(() => expect(result.current).toBe('gamma'));

  scrollAsReader(list, 60);
  await waitFor(() => expect(list.scrollTop).toBe(60));
  await frames(3);

  expect(result.current).toBe('gamma');
});

test('lets go of the mark once something else scrolls the heading off the screen', async () => {
  const { scroller, rows } = await openDocument(SHORT_LAST_SECTION);
  await scrollToEnd(scroller);
  const held: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME, held }));
  await waitFor(() => expect(result.current).toBe('gamma'));

  scroller.scrollTop = 0;

  await waitFor(() => expect(result.current).toBe('alpha'));
});

test('keeps a clicked heading marked while the jump to it is still on its way', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'alpha', 40);
  const held: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };

  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME, held }));
  await waitFor(() => expect(result.current).toBe('gamma'));

  await placeHeading(scroller, 'gamma', 40);
  await frames(3);

  expect(result.current).toBe('gamma');
});

test('a key pressed outside the document does not hand the mark back', async () => {
  const { scroller, rows } = await openDocument(SHORT_LAST_SECTION);
  await scrollToEnd(scroller);
  const outlineRow = document.createElement('button');
  document.body.append(outlineRow);
  strays.push(outlineRow);
  const held: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };
  const { result } = renderHook(() => useActiveHeading(rows, { documentPath: DOC_NAME, held }));
  await waitFor(() => expect(result.current).toBe('gamma'));

  outlineRow.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab' }));
  scroller.scrollTop -= 6;
  await frames(3);

  expect(result.current).toBe('gamma');
});

import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Suspense, useState } from 'react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { useSelectionContext } from '../hooks/use-selection-context';
import { __resetCacheForTests, mountTiptapEditor, type TiptapCacheEntry } from './editor-cache';
import { sharedExtensions } from './extensions/shared';
import {
  getSelectionContext,
  readCurrentSelectionContext,
  subscribeSelectionContext,
} from './selection-context';

const DOC_NAME = 'selection-context-at-read';
const PARAGRAPH = 'Seeded before the desktop window opened.';

let entryPromise: Promise<TiptapCacheEntry> | null = null;

vi.doMock('./DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useDocumentContext: () => ({
      principal: null,
      activePath: DOC_NAME,
      recycleDocument: () => {},
      openTarget: () => {},
    }),
  };
});
vi.doMock('../presence/identity', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useIdentity: () => ({ name: 'Tester', color: '#336699' }),
  };
});
vi.doMock('./mount-promise', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    mountTiptapEditorPromise: () => entryPromise,
  };
});
vi.doMock('./bubble-menu/BubbleMenuBar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    BubbleMenuBar: () => <div />,
  };
});
vi.doMock('./table-controls/TableCellHandles', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    TableCellHandles: () => <div />,
  };
});
vi.doMock('@/components/editor/SelectionAnnouncer', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    SelectionAnnouncer: () => <div />,
  };
});
vi.doMock('./interaction-layer', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    InteractionLayerView: () => <div />,
  };
});

const { TiptapEditor } = await import('./TiptapEditor');

let entry: TiptapCacheEntry;
let portalTarget: HTMLElement;

beforeEach(() => {
  const construction = document.createElement('div');
  portalTarget = document.createElement('div');
  document.body.append(portalTarget);
  const ydoc = new Y.Doc();
  const editor = new Editor({
    element: construction,
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Heading text above.' }] },
        { type: 'paragraph', content: [{ type: 'text', text: PARAGRAPH }] },
      ],
    },
  });
  entry = mountTiptapEditor({
    documentPath: DOC_NAME,
    container: construction,
    factory: () => ({
      editor,
      ydoc,
      ytext: ydoc.getText('source'),
      provider: {
        document: ydoc,
        awareness: new Awareness(ydoc),
        configuration: { name: DOC_NAME },
        on: () => {},
        off: () => {},
      } as unknown as HocuspocusProvider,
    }),
  });
  entryPromise = Promise.resolve(entry);
});

afterEach(() => {
  cleanup();
  entry.editor.destroy();
  __resetCacheForTests();
  entryPromise = null;
  portalTarget.remove();
});

function textRange(doc: PmNode, text: string): { from: number; to: number } {
  const ranges: Array<{ from: number; to: number }> = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) {
      ranges.push({ from: pos + 1, to: pos + 1 + node.content.size });
    }
    return !node.isTextblock;
  });
  const [range] = ranges;
  if (ranges.length !== 1 || range === undefined) {
    throw new Error(`expected one textblock reading "${text}", found ${ranges.length}`);
  }
  return range;
}

async function renderEditor(): Promise<void> {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <TiptapEditor provider={entry.provider} isSourceMode={false} portalTarget={portalTarget} />
      </Suspense>,
    );
  });
  await expect.element(page.getByText(PARAGRAPH)).toBeVisible();
}

test('a typing burst publishes the first and last activity times without delaying text', async () => {
  await renderEditor();
  const awareness = entry.provider.awareness;
  assert(awareness);
  const publish = vi.spyOn(awareness, 'setLocalStateField');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    publish.mockRestore();
    vi.useRealTimers();
  });
  const start = Date.now();
  const { view } = entry.editor;
  const times = () =>
    publish.mock.calls.filter(([key]) => key === 'lastActiveAt').map(([, time]) => time);
  for (const letter of 'abc') {
    view.dispatch(view.state.tr.insertText(letter));
    vi.advanceTimersByTime(5);
  }
  expect(view.state.doc.textContent.startsWith('abc')).toBe(true);
  expect(times()).toEqual([start]);
  vi.advanceTimersByTime(50);
  expect(times()).toEqual([start, start + 10]);
  view.dispatch(view.state.tr.insertText('d'));
  cleanup();
  vi.advanceTimersByTime(100);
  expect(times()).toEqual([start, start + 10]);
});

test('a local selection does not reveal the label of a peer with the same name', async () => {
  await renderEditor();
  const label = document.createElement('span');
  label.className = 'collaboration-cursor__label';
  label.textContent = 'Tester';
  document.body.append(label);
  onTestFinished(() => label.remove());
  const { from, to } = textRange(entry.editor.state.doc, PARAGRAPH);
  entry.editor.commands.setTextSelection({ from, to });
  expect(label.classList.contains('is-temporarily-visible')).toBe(false);
});

test('a read of the visual editor selection right after the person selects text returns that text', async () => {
  await renderEditor();
  expect(getSelectionContext(DOC_NAME, 'wysiwyg')).toBeNull();

  const { from, to } = textRange(entry.editor.state.doc, PARAGRAPH);
  entry.editor.commands.setTextSelection({ from, to });
  const atRead = readCurrentSelectionContext(DOC_NAME, 'wysiwyg');

  expect(entry.editor.state.selection.empty).toBe(false);
  expect(atRead).toMatchObject({ markdown: expect.stringContaining(PARAGRAPH) });
});

test('a read of the visual editor selection right after the person collapses it to a caret returns no selection', async () => {
  await renderEditor();
  const { from, to } = textRange(entry.editor.state.doc, PARAGRAPH);
  entry.editor.commands.setTextSelection({ from, to });
  await expect
    .poll(() => getSelectionContext(DOC_NAME, 'wysiwyg')?.markdown ?? null)
    .toContain(PARAGRAPH);

  entry.editor.commands.setTextSelection(from);
  const atRead = readCurrentSelectionContext(DOC_NAME, 'wysiwyg');

  expect(entry.editor.state.selection.empty).toBe(true);
  expect(atRead).toBeNull();
});

test('a subscriber to the selection store hears about a new selection once the editor publishes it, even after a read at the moment of the change', async () => {
  await renderEditor();
  let notifications = 0;
  onTestFinished(
    subscribeSelectionContext(() => {
      notifications += 1;
    }),
  );

  const { from, to } = textRange(entry.editor.state.doc, PARAGRAPH);
  entry.editor.commands.setTextSelection({ from, to });
  readCurrentSelectionContext(DOC_NAME, 'wysiwyg');

  await expect.poll(() => notifications).toBeGreaterThan(0);
  expect(getSelectionContext(DOC_NAME, 'wysiwyg')).toMatchObject({
    markdown: expect.stringContaining(PARAGRAPH),
  });
});

test('a component reading the selection through useSelectionContext shows a new selection without rendering in a loop', async () => {
  await renderEditor();
  const consoleError = vi.spyOn(console, 'error');
  onTestFinished(() => consoleError.mockRestore());
  let rerenderProbe: () => void = () => {};
  let renders = 0;
  function SelectionProbe() {
    const [, setTick] = useState(0);
    rerenderProbe = () => setTick((tick) => tick + 1);
    renders += 1;
    const snapshot = useSelectionContext(DOC_NAME, 'wysiwyg');
    return <output data-testid="selection-probe">{snapshot?.markdown ?? 'none'}</output>;
  }
  await act(async () => {
    render(<SelectionProbe />);
  });
  const probe = page.getByTestId('selection-probe');
  await expect.element(probe).toHaveTextContent('none');

  const { from, to } = textRange(entry.editor.state.doc, PARAGRAPH);
  entry.editor.commands.setTextSelection({ from, to });
  act(() => rerenderProbe());

  await expect.poll(() => probe.element().textContent).toContain(PARAGRAPH);
  expect(renders).toBeLessThan(10);
  expect(consoleError).not.toHaveBeenCalled();
});

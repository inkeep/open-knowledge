import type { HocuspocusProvider } from '@hocuspocus/provider';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { OUTLINE_NAV_EVENT, type OutlineNavDetail, OutlinePanel } from '@/components/OutlinePanel';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { EditorDocumentActivityProvider } from '@/editor/document-activity-context';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { queryClient } from '@/lib/data/query-client';
import {
  advanceTime,
  clickAndFlush,
  framesPassed,
  useControlledTime,
} from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DOC_NAME = 'guides/outline';

const state = vi.hoisted(() => ({
  documentContext: {
    activeProvider: null as unknown,
    activePath: 'guides/outline',
    readOnlyDocument: { documentPath: 'guides/outline', docExt: '.md' as const, content: '' },
  },
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => state.documentContext,
  useOptionalDocumentContext: () => state.documentContext,
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ pages: new Set<string>() }),
}));
vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-crew',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  documentPath: DOC_NAME,
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

const manager = new MarkdownManager({ extensions: coreExtensions });

let editor: Editor | null = null;

function section(heading: string, count: number): string {
  const title = heading.replace(/^#+ /, '');
  return [
    heading,
    ...Array.from({ length: count }, (_, line) => `${title}, line ${line + 1}.`),
  ].join('\n\n');
}

const SHORT_LAST_SECTION = [
  section('# Alpha', 60),
  section('## Beta', 60),
  section('## Gamma', 2),
].join('\n\n');

const REPEATED_TITLE = [
  section('# Notes', 40),
  section('## Notes', 40),
  section('## Notes 1', 40),
  section('## After', 40),
].join('\n\n');

const MANY_HEADINGS = Array.from({ length: 80 }, (_, index) => `## Heading ${index + 1}`).join(
  '\n\n',
);

function syncedProvider(markdown: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return { document, isSynced: true, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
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

async function scrollToEnd(scroller: HTMLElement): Promise<void> {
  let previous = Number.NaN;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    scroller.scrollTop = scroller.scrollHeight;
    await frames(2);
    if (scroller.scrollTop === previous) return;
    previous = scroller.scrollTop;
  }
  throw new Error('the document kept moving');
}

function outline(): HTMLElement {
  const nav = document.querySelector<HTMLElement>('nav[aria-label="Document outline"]');
  if (!nav) throw new Error('the outline is not showing');
  return nav;
}

function outlineScrollport(): HTMLElement {
  const panel = outline().closest<HTMLElement>('[data-slot="panel-body"]');
  if (!panel) throw new Error('the outline scrollport is not showing');
  return panel;
}

function markedRow(): string | null {
  return outline().querySelector('button[aria-current="location"]')?.textContent ?? null;
}

async function openBesideOutline(
  markdown: string,
  beforeRegister?: (editorScrollport: HTMLElement) => Promise<void>,
) {
  const opened = new Editor({ extensions: sharedExtensions, content: manager.parse(markdown) });
  editor = opened;
  const provider = syncedProvider(markdown);
  state.documentContext.activeProvider = provider;
  const view = renderWithI18n(
    <>
      <EditorDocumentActivityProvider active documentPath={DOC_NAME}>
        <div
          data-testid="editor-scroll-container"
          className="fixed inset-y-0 left-0 w-1/2 overflow-y-auto"
        >
          <EditorContent editor={opened} />
        </div>
      </EditorDocumentActivityProvider>
      <div className="fixed inset-y-0 right-0 w-1/2">
        <FileAccessContext value={SHARED_FILE}>
          <OutlinePanel documentPath={DOC_NAME} isSourceMode={false} />
        </FileAccessContext>
      </div>
    </>,
  );
  await waitFor(() => expect(getEditorView(opened)?.dom.isConnected).toBe(true));
  if (beforeRegister) await beforeRegister(view.getByTestId('editor-scroll-container'));
  registerEditor(DOC_NAME, opened);
  return { ...view, opened, source: provider.document.getText('source') };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('unavailable', { status: 500 })),
  );
});

afterEach(() => {
  cleanup();
  if (editor) {
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    editor = null;
  }
  queryClient.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

test('keeps the outline scroll position when the first current heading appears', async () => {
  const position = 400;

  await openBesideOutline(MANY_HEADINGS, async () => {
    const navigation = await waitFor(outline);
    const scrollport = navigation.closest<HTMLElement>('[data-slot="panel-body"]');
    if (!scrollport) throw new Error('the outline scrollport is not showing');
    expect(markedRow()).toBeNull();
    scrollport.scrollTop = position;
    expect(scrollport.scrollTop).toBe(position);
  });

  await waitFor(() => expect(markedRow()).toBe('Heading 1'));
  expect(outline().closest('[data-slot="panel-body"]')).toHaveProperty('scrollTop', position);
});

test('reveals the first current heading when the outline has not been scrolled', async () => {
  let firstCurrent: { position: number; visible: boolean } | undefined;
  let observer: MutationObserver | undefined;
  try {
    await openBesideOutline(MANY_HEADINGS, async (editorScrollport) => {
      const navigation = await waitFor(outline);
      const scrollport = navigation.closest('[data-slot="panel-body"]');
      if (!scrollport) throw new Error('the outline scrollport is not showing');

      await scrollToEnd(editorScrollport);
      expect(editorScrollport.scrollTop).toBeGreaterThan(0);
      expect(scrollport.scrollTop).toBe(0);
      expect(markedRow()).toBeNull();

      observer = new MutationObserver(() => {
        const row = navigation.querySelector('button[aria-current="location"]');
        if (!row || firstCurrent) return;
        const panelBounds = scrollport.getBoundingClientRect();
        const rowBounds = row.getBoundingClientRect();
        firstCurrent = {
          position: scrollport.scrollTop,
          visible: rowBounds.top >= panelBounds.top && rowBounds.bottom <= panelBounds.bottom,
        };
      });
      observer.observe(navigation, { subtree: true, attributeFilter: ['aria-current'] });
    });

    const revealed = await waitFor(() => {
      if (!firstCurrent) throw new Error('no heading became current');
      return firstCurrent;
    });
    expect(revealed.position).toBeGreaterThan(0);
    expect(revealed.visible).toBe(true);
  } finally {
    observer?.disconnect();
  }
});

test('follows the reader during paragraph edits before the outline republishes', async () => {
  const view = await openBesideOutline(SHORT_LAST_SECTION);
  const scroller = view.getByTestId('editor-scroll-container');
  await waitFor(() => expect(markedRow()).toBe('Alpha'));

  useControlledTime();
  view.source.insert(view.source.length, ' More prose.');
  await act(() => scrollToEnd(scroller));
  expect(markedRow()).toBe('Beta');
});

test('releases a clicked row when the reader scrolls while a heading edit is pending', async ({
  signal,
}) => {
  const view = await openBesideOutline(SHORT_LAST_SECTION);
  const scroller = view.getByTestId('editor-scroll-container');
  await scrollToEnd(scroller);
  await waitFor(() => expect(markedRow()).toBe('Beta'));

  const addition = '\n\n## Delta';
  useControlledTime();
  view.source.insert(view.source.length, addition);
  view.opened.commands.setContent(manager.parse(SHORT_LAST_SECTION + addition));
  await clickAndFlush(within(outline()).getByRole('button', { name: 'Gamma' }));
  expect(markedRow()).toBe('Gamma');
  scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 }));
  scroller.scrollTop = 0;
  await framesPassed(signal);
  expect(within(outline()).queryByRole('button', { name: 'Delta' })).toBeNull();
  expect(markedRow()).toBe('Alpha');
  await advanceTime(300);
  expect(within(outline()).getByRole('button', { name: 'Delta' })).toBeTruthy();
  expect(markedRow()).toBe('Alpha');
});

test('a level change to the current heading does not reveal it in a scrolled outline', async () => {
  const view = await openBesideOutline(MANY_HEADINGS);
  await waitFor(() => expect(markedRow()).toBe('Heading 1'));
  const panel = outlineScrollport();
  panel.scrollTop = 500;
  const position = panel.scrollTop;
  expect(position).toBeGreaterThan(0);
  useControlledTime();
  view.opened.commands.setContent(manager.parse(`#${MANY_HEADINGS}`));
  view.source.insert(0, '#');
  await advanceTime(300);
  expect(markedRow()).toBe('Heading 1');
  expect(panel.scrollTop).toBe(position);
});

test('reveals the section the reader scrolls to while a heading edit is pending', async ({
  signal,
}) => {
  const view = await openBesideOutline(MANY_HEADINGS);
  const scroller = view.getByTestId('editor-scroll-container');
  await waitFor(() => expect(markedRow()).toBe('Heading 1'));
  const panel = outlineScrollport();
  panel.scrollTop = 500;
  await framesPassed(signal);
  expect(panel.scrollTop).toBe(500);
  view.opened.commands.setContent(manager.parse(MANY_HEADINGS.replace('Heading 3', 'Edited')));
  const target = within(scroller).getByRole('heading', { name: 'Heading 4' });
  scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 }));
  scroller.scrollTop += target.getBoundingClientRect().top - 10;
  await framesPassed(signal);
  expect(markedRow()).toBe('Heading 4');
  expect(panel.scrollTop).toBeLessThan(500);
});

test('a click on the surviving duplicate wins over the previously marked row', async ({
  signal,
}) => {
  const view = await openBesideOutline(`## Heading 1\n\n${MANY_HEADINGS}`);
  const scroller = view.getByTestId('editor-scroll-container');
  const rows = await waitFor(() => within(outline()).getAllByRole('button', { name: 'Heading 1' }));
  const second = within(scroller).getAllByRole('heading', { name: 'Heading 1' })[1];
  scroller.scrollTop += second.getBoundingClientRect().top - 10;
  await waitFor(() => expect(rows[1]).toHaveAttribute('aria-current', 'location'));
  view.opened.commands.setContent(manager.parse(MANY_HEADINGS));
  scroller.scrollTop = 0;
  await framesPassed(signal);
  expect(rows[1]).toHaveAttribute('aria-current', 'location');
  await userEvent.click(rows[0]);
  await framesPassed(signal);
  expect(rows[0]).toHaveAttribute('aria-current', 'location');
});

test('keeps the outline still when the source publishes a duplicate before the editor', async ({
  signal,
}) => {
  const view = await openBesideOutline(MANY_HEADINGS);
  const scroller = view.getByTestId('editor-scroll-container');
  await waitFor(() => expect(markedRow()).toBe('Heading 1'));
  const panel = outlineScrollport();
  panel.scrollTop = 500;
  const position = panel.scrollTop;
  expect(position).toBeGreaterThan(0);
  useControlledTime();
  const duplicate = '## Heading 1\n\n';
  view.source.insert(0, duplicate);
  await advanceTime(300);
  const rows = within(outline()).getAllByRole('button', { name: 'Heading 1' });
  expect(rows).toHaveLength(2);
  expect(panel.scrollTop).toBe(position);

  view.opened.commands.setContent(manager.parse(duplicate + MANY_HEADINGS));
  const original = within(scroller).getAllByRole('heading', { name: 'Heading 1' })[1];
  scroller.scrollTop += original.getBoundingClientRect().top - 10;
  scroller.dispatchEvent(new Event('scroll'));
  await framesPassed(signal);
  expect(rows[1]).toHaveAttribute('aria-current', 'location');
  expect(panel.scrollTop).toBe(position);
});

test.for([0, 1])(
  'keeps the outline still when the original becomes duplicate row %i in the editor first',
  async (originalIndex, { signal }) => {
    const view = await openBesideOutline(MANY_HEADINGS);
    const scroller = view.getByTestId('editor-scroll-container');
    await waitFor(() => expect(markedRow()).toBe('Heading 1'));
    const panel = outlineScrollport();
    panel.scrollTop = 500;
    const position = panel.scrollTop;
    expect(position).toBeGreaterThan(0);
    const firstRows = () => within(outline()).getAllByRole('button', { name: 'Heading 1' });

    const duplicate = '## Heading 1\n\n';
    view.opened.commands.setContent(manager.parse(duplicate + MANY_HEADINGS));
    const original = within(scroller).getAllByRole('heading', { name: 'Heading 1' })[originalIndex];
    scroller.scrollTop += original.getBoundingClientRect().top - 10;
    scroller.dispatchEvent(new Event('scroll'));
    await framesPassed(signal);
    expect(markedRow()).toBe('Heading 1');
    expect(panel.scrollTop).toBe(position);

    const insertedAt = originalIndex === 1 ? 0 : duplicate.length;
    view.source.insert(insertedAt, duplicate);
    await waitFor(() => expect(firstRows()).toHaveLength(2));
    await waitFor(() =>
      expect(firstRows()[originalIndex]).toHaveAttribute('aria-current', 'location'),
    );
    expect(panel.scrollTop).toBe(position);

    view.opened.commands.setContent(manager.parse(MANY_HEADINGS));
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event('scroll'));
    await framesPassed(signal);
    expect(firstRows()[originalIndex]).toHaveAttribute('aria-current', 'location');
    expect(panel.scrollTop).toBe(position);

    view.source.delete(insertedAt, duplicate.length);
    await waitFor(() => expect(firstRows()).toHaveLength(1));
    await waitFor(() => expect(firstRows()[0]).toHaveAttribute('aria-current', 'location'));
    expect(panel.scrollTop).toBe(position);
  },
);

test('the outline row you click is the one marked, even for a short section at the end of the page', async () => {
  const view = await openBesideOutline(SHORT_LAST_SECTION);
  await waitFor(() =>
    expect(within(outline()).getByRole('button', { name: 'Gamma' })).toBeTruthy(),
  );

  await scrollToEnd(view.getByTestId('editor-scroll-container'));
  await waitFor(() => expect(markedRow()).toBe('Beta'));

  await userEvent.click(within(outline()).getByRole('button', { name: 'Gamma' }));

  await waitFor(() => expect(markedRow()).toBe('Gamma'));
});

test('rows that share a link name tell the editor which of them was clicked', async () => {
  await openBesideOutline(REPEATED_TITLE);
  const seen: OutlineNavDetail[] = [];
  const listener = (event: Event) => seen.push((event as CustomEvent<OutlineNavDetail>).detail);
  window.addEventListener(OUTLINE_NAV_EVENT, listener);
  try {
    await waitFor(() =>
      expect(within(outline()).getByRole('button', { name: 'Notes 1' })).toBeTruthy(),
    );
    const [, secondNotes] = within(outline()).getAllByRole('button', { name: 'Notes' });
    await userEvent.click(secondNotes);
    await userEvent.click(within(outline()).getByRole('button', { name: 'Notes 1' }));
  } finally {
    window.removeEventListener(OUTLINE_NAV_EVENT, listener);
  }

  expect(seen.map(({ slug, occurrence }) => ({ slug, occurrence }))).toEqual([
    { slug: 'notes-1', occurrence: 0 },
    { slug: 'notes-1', occurrence: 1 },
  ]);
});

test('the outline shows the heading text when a trailing space is bold', async () => {
  const view = await openBesideOutline('## Cedar**&#x20;**');
  const heading = view.getByRole('heading', { level: 2, name: 'Cedar' });
  expect(heading.innerText.trimEnd()).toBe('Cedar');

  const navigation = await view.findByRole('navigation', { name: 'Document outline' });
  const row = await within(navigation).findByRole('button', { name: /^Cedar/ });
  expect(row.innerText.trimEnd()).toBe('Cedar');
});

test('the outline keeps literal punctuation while showing the words of a formatted heading', async () => {
  const view = await openBesideOutline(
    '## 1. **Maple** `**Juniper**` [Willow](https://example.invalid/leaf) Birch\\* and **North',
  );
  const expected = '1. Maple **Juniper** Willow Birch* and **North';
  expect(within(view.getByRole('textbox')).getByRole('heading', { level: 2 }).innerText).toBe(
    expected,
  );

  const navigation = await view.findByRole('navigation', { name: 'Document outline' });
  const row = await within(navigation).findByRole('button', { name: /^(?!Copy link to ).*Maple/ });
  const copy = within(navigation).getByRole('button', { name: /^Copy link to / });
  expect.soft(row.innerText).toBe(expected);
  expect.soft(row.title).toBe(expected);
  expect(copy).toHaveAccessibleName(`Copy link to ${expected}`);
});

test('the outline keeps a named navigation button when a heading has only a marked space', async () => {
  const view = await openBesideOutline('## **&#x20;**');
  const heading = within(view.getByRole('textbox')).getByRole('heading', { level: 2 });
  expect(heading.innerText.trim()).toBe('');

  const navigation = await view.findByRole('navigation', { name: 'Document outline' });
  const row = await within(navigation).findByRole('button', { name: /^(?!Copy link to\b)/ });
  expect(row).toHaveAccessibleName(/\S/);
});

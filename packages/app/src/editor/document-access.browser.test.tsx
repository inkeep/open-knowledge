import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { getSchema, type NodeViewProps } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from '@/lib/brain-role-principal.test-helper';
import { toast } from '@/lib/toast';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { getEditorForDoc } from './active-editor';

const poolEntries: unknown[] = [];
const codeEditorLoad = vi.hoisted(() => ({ current: Promise.withResolvers<void>() }));

vi.mock('./extensions/RawMdxFallbackCMView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./extensions/RawMdxFallbackCMView')>();
  const { createElement, use } = await import('react');
  return {
    ...actual,
    RawMdxFallbackView: (props: NodeViewProps) => {
      use(codeEditorLoad.current.promise);
      return createElement(actual.RawMdxFallbackView, props);
    },
  };
});

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));
vi.mock(import('@/lib/brain-listing'), () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));
vi.mock('@/components/ExcalidrawDocEditor', () => ({
  ExcalidrawDocEditor: () => <div data-testid="drawing-editor" />,
}));
vi.mock('@/components/DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EditorActivityPool } = await import('@/components/EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { PropertyProvider } = await import('@/components/PropertyContext');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { markReadOnlyDocumentProvider } = await import('./read-only-document');
const { __resetCacheForTests } = await import('./editor-cache');
const { setCommentsAvailable, __resetCommentsAvailabilityForTests } = await import(
  '@/comments/provider'
);
const { emitStartComment } = await import('@/comments/thread-bus');
const { sharedExtensions } = await import('./extensions/shared');

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const PAGE = 'handbook/notes';
const TEXT_FILE = 'handbook/config.json';
const DRAWING = 'handbook/board.excalidraw';
const DIAGRAM = 'handbook/flow.mmd';
const DIAGRAM_SOURCE = 'graph TD\n  A[Start] --> B[Finish]\n';
const FRONTMATTER = '---\nowner: Dana\n---\n';
const BODY = 'Shared notes for the team';
const realFetch = globalThis.fetch;
const created: Y.Doc[] = [];

type ClientState = 'file view' | 'Project Viewer' | 'Project Editor';

const FILE_ACCESS: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: BRAIN_ID,
  documentId: '22222222-2222-4333-8444-555555555555',
  documentPath: PAGE,
  docExt: '.md',
  principalId: 'principal-reader',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function enter(state: ClientState) {
  if (state === 'file view') return;
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor(state === 'Project Viewer' ? 'viewer' : 'editor'));
}

function workspaceBecomesReadOnly() {
  bindBrowserBrainPrincipal(brainPrincipalInReadOnlyWorkspace('editor', 'principal-editor'));
}

function workspaceBecomesEditable() {
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
}

function pageDocument(): Y.Doc {
  const document = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(BODY)]);
  document.getXmlFragment('default').insert(0, [paragraph]);
  document.getText('source').insert(0, `${BODY}\n`);
  return document;
}

function pageWithBlocksDocument(markdown: string): Y.Doc {
  const document = new Y.Doc();
  const json = new MarkdownManager({
    extensions: sharedExtensions,
    unknownComponents: 'source',
  }).parse(markdown);
  prosemirrorJSONToYXmlFragment(
    getSchema(sharedExtensions),
    json,
    document.getXmlFragment('default'),
  );
  document.getText('source').insert(0, markdown);
  return document;
}

function pageWithPropertiesDocument(): Y.Doc {
  const document = pageDocument();
  document.getText('source').insert(0, FRONTMATTER);
  return document;
}

function drawingDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, '{"type":"excalidraw","elements":[]}\n');
  return document;
}

function textDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, '{"team":"handbook"}\n');
  return document;
}

function openEntry(state: ClientState, documentPath: string, document: Y.Doc) {
  created.push(document);
  const provider = {
    document,
    awareness: new Awareness(document),
    configuration: { name: documentPath },
    on: () => {},
    off: () => {},
  };
  if (state === 'file view') markReadOnlyDocumentProvider(provider as never);
  poolEntries.push({
    documentPath,
    provider,
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  });
}

async function mount(state: ClientState, documentPath: string, isSourceMode = false) {
  await act(async () => {
    renderWithPersonalSettings(
      <FileAccessContext value={state === 'file view' ? FILE_ACCESS : null}>
        <TooltipProvider>
          <PropertyProvider>
            <ConflictsProvider>
              <EditorActivityPool
                activePath={documentPath}
                focusedPath={documentPath}
                isSourceMode={isSourceMode}
                onRecycle={() => {}}
              />
            </ConflictsProvider>
          </PropertyProvider>
        </TooltipProvider>
      </FileAccessContext>,
    );
  });
}

async function openPage(state: ClientState) {
  enter(state);
  const document = pageDocument();
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  const editor = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.ProseMirror');
    expect(element?.textContent).toContain(BODY);
    return element as HTMLElement;
  });
  return { document, editor };
}

function pageText(document: Y.Doc): string {
  return document.getXmlFragment('default').toString();
}

function pasteEvent(data: DataTransfer): ClipboardEvent {
  return new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
}

const BUBBLE_WINDOW_MS = 1_000;

function observeBubble(): () => boolean {
  let shown = window.document.querySelector('[data-testid="bubble-menu-bar"]') !== null;
  const observer = new MutationObserver(() => {
    if (window.document.querySelector('[data-testid="bubble-menu-bar"]') !== null) shown = true;
  });
  observer.observe(window.document.body, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    return shown;
  };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(() => {
  cleanup();
  for (const bubble of window.document.querySelectorAll('[data-testid="bubble-menu-bar"]'))
    bubble.remove();
  __resetCacheForTests();
  __resetCommentsAvailabilityForTests();
  setBrowserBrainId(null);
  for (const document of created) document.destroy();
  created.length = 0;
  poolEntries.length = 0;
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function stubConflicts() {
  globalThis.fetch = (() => Promise.resolve(Response.json({ conflicts: [] }))) as typeof fetch;
}

const STATES = [
  { state: 'file view', edits: false },
  { state: 'Project Viewer', edits: false },
  { state: 'Project Editor', edits: true },
] as const satisfies readonly { state: ClientState; edits: boolean }[];

describe.each(STATES)('a page opened in the $state', ({ state, edits }) => {
  test(edits ? 'takes typing' : 'does not take typing', async () => {
    stubConflicts();
    const { document, editor } = await openPage(state);
    expect(editor.getAttribute('contenteditable')).toBe(String(edits));
    await userEvent.click(editor);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} typed here');
    if (edits) await waitFor(() => expect(pageText(document)).toContain('typed here'));
    else {
      await nextFrame();
      expect(pageText(document)).not.toContain('typed here');
      expect(editor.textContent).not.toContain('typed here');
    }
  });

  test(edits ? 'shows the formatting toolbar' : 'shows no formatting toolbar', async () => {
    stubConflicts();
    const { editor } = await openPage(state);
    await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
    await waitFor(() => expect(window.getSelection()?.toString()).toContain(BODY));
    if (edits)
      await waitFor(() => expect(screen.getByTestId('bubble-menu-bar')).toBeTruthy(), {
        timeout: BUBBLE_WINDOW_MS * 4,
      });
    else {
      const shown = observeBubble();
      await new Promise((resolve) => setTimeout(resolve, BUBBLE_WINDOW_MS));
      expect(shown()).toBe(false);
    }
  });

  test(edits ? 'takes pasted text' : 'ignores pasted text and images', async () => {
    stubConflicts();
    const notices = vi.spyOn(toast, 'show');
    const { document, editor } = await openPage(state);
    await userEvent.click(editor);
    const text = new DataTransfer();
    text.setData('text/plain', 'pasted words');
    editor.dispatchEvent(pasteEvent(text));
    if (edits) {
      await waitFor(() => expect(pageText(document)).toContain('pasted words'));
      return;
    }
    const image = new DataTransfer();
    image.items.add(
      new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' }),
    );
    editor.dispatchEvent(pasteEvent(image));
    await nextFrame();
    expect(pageText(document)).not.toContain('pasted words');
    expect(notices).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
  });

  test(edits ? 'opens a comment composer' : 'offers no comments', async () => {
    stubConflicts();
    setCommentsAvailable(true);
    const { editor } = await openPage(state);
    await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
    const mounted = getEditorForDoc(PAGE);
    if (mounted === null) throw new Error('The page has no mounted editor.');
    act(() => emitStartComment(mounted));
    if (edits) expect(await screen.findByRole('textbox', { name: 'Add a comment' })).toBeTruthy();
    else {
      await nextFrame();
      expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
    }
  });
});

async function openFile(
  state: ClientState,
  documentPath: string,
  document: Y.Doc,
  isSourceMode = false,
) {
  stubConflicts();
  enter(state);
  openEntry(state, documentPath, document);
  await mount(state, documentPath, isSourceMode);
}

async function sourceContent(text: string): Promise<HTMLElement> {
  return waitFor(
    () => {
      const element = window.document.querySelector<HTMLElement>('.cm-content');
      expect(element?.textContent).toContain(text);
      return element as HTMLElement;
    },
    { timeout: 15_000 },
  );
}

describe.each(STATES)('a text file opened in the $state', ({ state, edits }) => {
  test(`opens in its text editor, which ${edits ? 'takes' : 'does not take'} typing`, async () => {
    const document = textDocument();
    await openFile(state, TEXT_FILE, document);
    const content = await sourceContent('handbook');
    expect(window.document.querySelector('[data-text-doc-editor]')).not.toBeNull();
    expect(content.getAttribute('contenteditable')).toBe(String(edits));
    await userEvent.click(content);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
    if (edits)
      await waitFor(() => expect(document.getText('source').toString()).toContain('typed'));
    else {
      await nextFrame();
      expect(document.getText('source').toString()).not.toContain('typed');
      expect(content.textContent).not.toContain('typed');
      document.getText('source').insert(0, 'from a peer ');
      await waitFor(() => expect(content.textContent).toContain('from a peer'));
    }
  });
});

describe.each(STATES)('a drawing opened in the $state', ({ state }) => {
  test('opens in the drawing editor', async () => {
    await openFile(state, DRAWING, drawingDocument());
    expect(await screen.findByTestId('drawing-editor')).toBeTruthy();
    expect(window.document.querySelector('.cm-content')).toBeNull();
  });
});

function diagramDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, DIAGRAM_SOURCE);
  return document;
}

async function diagramNode(label: string): Promise<Element> {
  return waitFor(
    () => {
      const node = [
        ...window.document.querySelectorAll('[data-mermaid-doc-editor] [data-mw-entity]'),
      ].find((element) => element.textContent?.includes(label));
      expect(node).toBeDefined();
      return node as Element;
    },
    { timeout: 15_000 },
  );
}

function labelEditor(): HTMLElement | null {
  return window.document.querySelector<HTMLElement>(
    '[data-mermaid-doc-editor] [contenteditable="true"]',
  );
}

describe.each(STATES)('a Mermaid diagram opened in the $state', ({ state, edits }) => {
  test(
    edits ? 'renders the diagram and takes a label edit' : 'renders the diagram and takes no edit',
    async () => {
      const document = diagramDocument();
      await openFile(state, DIAGRAM, document);
      expect(window.document.querySelector('.cm-content')).toBeNull();
      await userEvent.dblClick(await diagramNode('Start'));
      if (edits) {
        await waitFor(() => expect(labelEditor()).not.toBeNull());
        await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Begin{Enter}');
        await waitFor(() => expect(document.getText('source').toString()).toContain('Begin'));
        return;
      }
      await nextFrame();
      expect(labelEditor()).toBeNull();
      await userEvent.keyboard('Begin{Enter}');
      await nextFrame();
      expect(document.getText('source').toString()).toBe(DIAGRAM_SOURCE);
      document.getText('source').insert(DIAGRAM_SOURCE.length, '  B --> C[Shipped]\n');
      expect(await diagramNode('Shipped')).toBeTruthy();
    },
  );

  test(`shows source that ${edits ? 'takes' : 'does not take'} typing`, async () => {
    const document = diagramDocument();
    await openFile(state, DIAGRAM, document, true);
    const content = await sourceContent('Finish');
    expect(content.getAttribute('contenteditable')).toBe(String(edits));
    await userEvent.click(content);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
    if (edits)
      await waitFor(() => expect(document.getText('source').toString()).toContain('typed'));
    else {
      await nextFrame();
      expect(document.getText('source').toString()).toBe(DIAGRAM_SOURCE);
      expect(content.textContent).not.toContain('typed');
    }
  });
});

async function openPageWithProperties(state: ClientState) {
  stubConflicts();
  setCommentsAvailable(true);
  enter(state);
  const document = pageWithPropertiesDocument();
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  const owner = await screen.findByRole('textbox', { name: 'owner value' });
  return { document, owner: owner as HTMLTextAreaElement };
}

function editByAnotherPerson(document: Y.Doc, from: string, to: string) {
  const remote = new Y.Doc();
  created.push(remote);
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
  const source = remote.getText('source');
  const at = source.toString().indexOf(from);
  remote.transact(() => {
    source.delete(at, from.length);
    source.insert(at, to);
  });
  Y.applyUpdate(document, Y.encodeStateAsUpdate(remote), { savedCopy: true });
}

async function openPageWithDiagram(state: ClientState): Promise<Y.Doc> {
  enter(state);
  const document = pageWithBlocksDocument(`${BODY}\n\n\`\`\`mermaid\n${DIAGRAM_SOURCE}\`\`\`\n`);
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  return document;
}

function diagramChart(document: Y.Doc): string {
  const block = document
    .getXmlFragment('default')
    .toArray()
    .find((child) => child instanceof Y.XmlElement && child.nodeName === 'jsxComponent');
  const props = block instanceof Y.XmlElement ? block.getAttribute('props') : undefined;
  return (props as { chart?: string } | undefined)?.chart ?? '';
}

function inFullscreen(selector: string): Element[] {
  return [...window.document.querySelectorAll(`[role="dialog"] ${selector}`)];
}

async function openFullScreenNode(state: ClientState, label: string) {
  const document = await openPageWithDiagram(state);
  expect(diagramChart(document)).toBe(DIAGRAM_SOURCE.trimEnd());
  const controls = await screen.findByRole(
    'toolbar',
    { name: 'Mermaid diagram controls' },
    { timeout: 15_000 },
  );
  await userEvent.click(within(controls).getByRole('button', { name: 'Expand diagram' }));
  const node = await waitFor(
    () => {
      const found = inFullscreen('[data-mw-entity]').find((element) =>
        element.textContent?.includes(label),
      );
      expect(found).toBeDefined();
      return found as Element;
    },
    { timeout: 15_000 },
  );
  return { document, node, fullscreen: screen.getByRole('dialog', { name: 'Mermaid diagram' }) };
}

describe.each(STATES)('a Mermaid block on a page opened in the $state', ({ state, edits }) => {
  test(
    edits ? 'takes a label edit in its fullscreen view' : 'is view only in its fullscreen view',
    async () => {
      const { document, node, fullscreen } = await openFullScreenNode(state, 'Start');
      expect(within(fullscreen).queryByText('View only') === null).toBe(edits);
      await userEvent.dblClick(node);
      if (edits) {
        await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).not.toHaveLength(0));
        await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Begin{Enter}');
        await waitFor(() => expect(diagramChart(document)).toContain('A[Begin]'));
        return;
      }
      await nextFrame();
      expect(inFullscreen('[contenteditable="true"]')).toHaveLength(0);
      await userEvent.keyboard('Begin{Enter}');
      await nextFrame();
      expect(diagramChart(document)).toBe(DIAGRAM_SOURCE.trimEnd());
    },
  );

  test('Escape closes its fullscreen view after a node is selected', async () => {
    const { node, fullscreen } = await openFullScreenNode(state, 'Start');
    await userEvent.click(node);
    await waitFor(() => expect(fullscreen.contains(window.document.activeElement)).toBe(true));
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Mermaid diagram' })).toBeNull(),
    );
  });

  if (edits) {
    test('Escape during a label edit in its fullscreen view cancels only the edit', async () => {
      const { document, node, fullscreen } = await openFullScreenNode(state, 'Start');
      await userEvent.dblClick(node);
      await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).not.toHaveLength(0));
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).toHaveLength(0));
      expect(fullscreen.isConnected).toBe(true);
      expect(fullscreen).toHaveAttribute('data-open');
      expect(diagramChart(document)).toBe(DIAGRAM_SOURCE.trimEnd());
    });
  }
});

describe.each(STATES)('properties of a page opened in the $state', ({ state, edits }) => {
  test(
    edits ? 'show edit controls and take an edit' : 'show live values with no edit controls',
    async () => {
      const { document, owner } = await openPageWithProperties(state);
      const panel = screen.getByTestId('property-panel');
      expect(owner.value).toBe('Dana');
      const controls = [
        'add-property-trigger',
        'property-remove-button',
        'property-drag-handle',
        'property-comment-button',
      ].map((testId) => panel.querySelector(`[data-testid="${testId}"]`) !== null);
      expect(controls).toEqual([edits, edits, edits, edits]);
      expect(panel.querySelector('[data-testid="type-icon-button"]') !== null).toBe(edits);
      expect(owner.readOnly).toBe(!edits);
      await userEvent.click(owner);
      await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}son{Enter}');
      if (edits) {
        await waitFor(() => expect(document.getText('source').toString()).toContain('Danason'));
        return;
      }
      await nextFrame();
      expect(document.getText('source').toString()).toContain('owner: Dana\n');
      editByAnotherPerson(document, 'Dana', 'Ravi');
      await waitFor(() => expect(owner.value).toBe('Ravi'));
    },
  );
});

test('a Brain Viewer sees an edit that arrives from a saved copy or another person', async () => {
  stubConflicts();
  const { document, editor } = await openPage('Project Viewer');
  const remote = new Y.Doc();
  created.push(remote);
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('Added by an editor')]);
  remote.getXmlFragment('default').insert(1, [paragraph]);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(remote), { savedCopy: true });
  await waitFor(() => expect(editor.textContent).toContain('Added by an editor'));
});

test('a re-read principal for the same person replaces their access', () => {
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-a'));
  expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true });
  bindBrowserBrainPrincipal(brainPrincipalFor('viewer', 'principal-a'));
  expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false });
});

test('an open page follows brain permission changes without remounting or focusing', async () => {
  stubConflicts();
  const { document, editor } = await openPage('Project Editor');
  const mounted = getEditorForDoc(PAGE);
  expect(mounted).not.toBeNull();
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('false'));
  expect(getEditorForDoc(PAGE)).toBe(mounted);
  await userEvent.click(editor);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} refused');
  expect(pageText(document)).not.toContain('refused');
  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
  await userEvent.click(editor);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} restored');
  await waitFor(() => expect(pageText(document)).toContain('restored'));
});

async function openPageWithBlocks(markdown: string) {
  enter('Project Editor');
  openEntry('Project Editor', PAGE, pageWithBlocksDocument(`${BODY}\n\n${markdown}\n`));
  await mount('Project Editor', PAGE);
}

test("an open page's Embed resize handles and block controls follow brain permission changes without remounting", async () => {
  await openPageWithBlocks('<Embed src="http://127.0.0.1:9/embed" />');
  const embed = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.ok-embed');
    expect(element).not.toBeNull();
    return element as HTMLElement;
  });
  const resizeHandles = () => embed.querySelectorAll('[aria-label^="Resize"]').length;
  const embedGear = () => embed.closest('[data-component-name]')?.querySelector('[data-jsx-gear]');
  expect(resizeHandles()).toBeGreaterThan(0);
  expect(embedGear()).not.toBeNull();

  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(resizeHandles()).toBe(0));
  expect(embedGear()).toBeNull();
  expect(window.document.querySelector('.ok-embed')).toBe(embed);

  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(resizeHandles()).toBeGreaterThan(0));
  expect(embedGear()).not.toBeNull();
  expect(window.document.querySelector('.ok-embed')).toBe(embed);
});

test('Inline Math Properties closes when a brain permission change makes the page read-only', async () => {
  await openPageWithBlocks('Euler wrote $x^2$ once.');
  const formula = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.math-inline-trigger .katex-html');
    expect(element).not.toBeNull();
    return element as HTMLElement;
  });
  await userEvent.click(formula);
  await screen.findByText('Inline Math Properties');

  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(screen.queryByText('Inline Math Properties')).toBeNull());
});

test('an open source view follows brain permission changes', async () => {
  const document = pageDocument();
  await openFile('Project Editor', PAGE, document, true);
  const content = await sourceContent(BODY);
  expect(content.getAttribute('contenteditable')).toBe('true');
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('false'));
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} refused');
  await nextFrame();
  expect(document.getText('source').toString()).not.toContain('refused');
  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('true'));
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} restored');
  await waitFor(() => expect(document.getText('source').toString()).toContain('restored'));
});

test('an open Mermaid source pane follows brain permission changes', async () => {
  const document = diagramDocument();
  await openFile('Project Editor', DIAGRAM, document, true);
  const content = await sourceContent('Finish');
  expect(content.getAttribute('contenteditable')).toBe('true');
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('false'));
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
  await nextFrame();
  expect(document.getText('source').toString()).toBe(DIAGRAM_SOURCE);
});

test('a source view parked while editable reopens read-only after a downgrade', async () => {
  const document = pageDocument();
  await openFile('Project Editor', PAGE, document, true);
  expect((await sourceContent(BODY)).getAttribute('contenteditable')).toBe('true');
  cleanup();
  act(() => workspaceBecomesReadOnly());
  await mount('Project Editor', PAGE, true);
  const content = await sourceContent(BODY);
  expect(content.getAttribute('contenteditable')).toBe('false');
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} refused');
  await nextFrame();
  expect(document.getText('source').toString()).not.toContain('refused');
});

test('an open page rejects local transactions after a downgrade and still receives peer edits', async () => {
  stubConflicts();
  const { document, editor } = await openPage('Project Editor');
  const mounted = getEditorForDoc(PAGE);
  if (mounted === null) throw new Error('The page editor did not mount');
  act(() => workspaceBecomesReadOnly());
  act(() => mounted.commands.insertContent('refused command'));
  expect(pageText(document)).not.toContain('refused command');
  const remote = new Y.Doc();
  created.push(remote);
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('An authorized peer edit')]);
  remote.getXmlFragment('default').insert(1, [paragraph]);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(remote));
  await waitFor(() => expect(editor.textContent).toContain('An authorized peer edit'));
});

describe('while the brain finishes opening', () => {
  const CHECKING = { phase: 'checking', done: 1, total: 10 } as const;
  const FAILED = {
    phase: 'failed',
    failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  } as const;

  afterEach(() => {
    act(() => setBrainOpenState(BRAIN_OPEN));
  });

  test('a page takes no typing during the check or after a failed one, then takes it in place at the open', async () => {
    stubConflicts();
    act(() => setBrainOpenState(CHECKING));
    const { document, editor } = await openPage('Project Editor');
    const mounted = getEditorForDoc(PAGE);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    await userEvent.click(editor);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} held');
    await nextFrame();
    expect(pageText(document)).not.toContain('held');

    act(() => setBrainOpenState(FAILED));
    await nextFrame();
    expect(editor.getAttribute('contenteditable')).toBe('false');

    act(() => setBrainOpenState(BRAIN_OPEN));
    await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
    expect(getEditorForDoc(PAGE)).toBe(mounted);
    await userEvent.click(editor);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} typed after');
    await waitFor(() => expect(pageText(document)).toContain('typed after'));
  });

  test('an unknown component keeps its source box and its bytes when the brain finishes opening', async () => {
    stubConflicts();
    act(() => setBrainOpenState(CHECKING));
    enter('Project Editor');
    const markdown = '<Steps>\n\n<Step>\n\nOriginal step body.\n\n</Step>\n\n</Steps>\n';
    const document = pageWithBlocksDocument(markdown);
    openEntry('Project Editor', PAGE, document);
    codeEditorLoad.current.resolve();
    await mount('Project Editor', PAGE);
    const mounted = getEditorForDoc(PAGE);
    const editor = await waitFor(() => {
      const element = window.document.querySelector<HTMLElement>('.ProseMirror');
      expect(element?.textContent).toContain('Original step body.');
      return element as HTMLElement;
    });
    expect(editor.getAttribute('contenteditable')).toBe('false');
    await nextFrame();

    act(() => setBrainOpenState(BRAIN_OPEN));
    await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
    await waitFor(() =>
      expect(editor.querySelector('.raw-mdx-fallback-cm .cm-content')).not.toBeNull(),
    );
    expect(getEditorForDoc(PAGE)).toBe(mounted);
    expect(document.getText('source').toString()).toBe(markdown);
  });

  test('a page open while the check runs still shows edits from the server', async () => {
    stubConflicts();
    act(() => setBrainOpenState(CHECKING));
    const { document, editor } = await openPage('Project Editor');
    const remote = new Y.Doc();
    created.push(remote);
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Imported during the check')]);
    remote.getXmlFragment('default').insert(1, [paragraph]);
    Y.applyUpdate(document, Y.encodeStateAsUpdate(remote));
    await waitFor(() => expect(editor.textContent).toContain('Imported during the check'));
  });

  test.each([
    ['a page in source mode', PAGE, pageDocument, BODY],
    ['a Mermaid diagram in source mode', DIAGRAM, diagramDocument, 'Finish'],
  ])(
    '%s takes no typing during the check, then takes it in place at the open',
    async (_name, documentPath, build, shown) => {
      const document = build();
      act(() => setBrainOpenState(CHECKING));
      await openFile('Project Editor', documentPath, document, true);
      const content = await sourceContent(shown);
      const before = document.getText('source').toString();
      expect(content.getAttribute('contenteditable')).toBe('false');
      await userEvent.click(content);
      await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}held');
      await nextFrame();
      expect(document.getText('source').toString()).toBe(before);

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('true'));
      expect(content.isConnected).toBe(true);
      await userEvent.click(content);
      await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
      await waitFor(() => expect(document.getText('source').toString()).toContain('typed'));
    },
  );
});

const BROKEN = '<Foo>Broken block</Bar>';

function malformedPageDocument(): Y.Doc {
  const document = pageDocument();
  const block = new Y.XmlElement('rawMdxFallback');
  block.setAttribute('reason', 'Expected a closing tag for <Foo>');
  block.insert(0, [new Y.XmlText(BROKEN)]);
  document.getXmlFragment('default').insert(1, [block]);
  document.getText('source').insert(document.getText('source').length, `\n${BROKEN}\n`);
  return document;
}

async function openMalformedPage(state: ClientState) {
  stubConflicts();
  enter(state);
  const document = malformedPageDocument();
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  const block = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>(
      '[data-raw-mdx-source-text], .raw-mdx-fallback-wrapper',
    );
    expect(element?.textContent).toContain(BROKEN);
    return element as HTMLElement;
  });
  return { document, block };
}

function blockSource(document: Y.Doc): string {
  const block = document.getXmlFragment('default').get(1);
  if (!(block instanceof Y.XmlElement)) throw new Error('The page lost its malformed block');
  return block.toArray().join('');
}

function loadingSource(): HTMLTextAreaElement | null {
  return window.document.querySelector('[data-raw-mdx-source-text] textarea');
}

async function loadedSource(): Promise<HTMLElement> {
  codeEditorLoad.current.resolve();
  return sourceContent(BROKEN);
}

const READ_ONLY_NAME = 'Broken MDX source: Expected a closing tag for <Foo>';

function blockAffordances() {
  const wrapper = window.document.querySelector('.raw-mdx-fallback-wrapper');
  return {
    deleteButton: screen.queryByRole('button', { name: 'Delete block' }) !== null,
    draggable: wrapper?.getAttribute('draggable') === 'true',
    dragHandle: wrapper?.hasAttribute('data-drag-handle') === true,
  };
}

describe('a malformed MDX block', () => {
  beforeEach(() => {
    codeEditorLoad.current = Promise.withResolvers<void>();
  });

  test.each(STATES)(
    'opened in the $state while its code editor loads shows its source, editable: $edits',
    async ({ state, edits }) => {
      const { document, block } = await openMalformedPage(state);
      expect(block.hasAttribute('data-raw-mdx-source-text')).toBe(true);
      const source = loadingSource();
      expect(source !== null).toBe(edits);
      if (source === null) {
        expect(block.querySelector('pre')?.textContent).toBe(BROKEN);
        return;
      }
      await userEvent.click(source);
      await userEvent.keyboard('{End} typed');
      await waitFor(() => expect(blockSource(document)).toContain(' typed'));
    },
  );

  test('stops taking typing while its code editor loads when access is downgraded in place', async () => {
    const { document, block } = await openMalformedPage('Project Editor');
    expect(loadingSource()).not.toBeNull();
    act(() => workspaceBecomesReadOnly());
    expect(loadingSource()).toBeNull();
    expect(block.isConnected).toBe(true);
    expect(block.querySelector('pre')?.textContent).toBe(BROKEN);
    act(() => workspaceBecomesEditable());
    const source = loadingSource();
    if (source === null) throw new Error('The loading block stayed read-only after the upgrade');
    await userEvent.click(source);
    await userEvent.keyboard('{End} restored');
    await waitFor(() => expect(blockSource(document)).toContain(' restored'));
  });

  test('carries typing from the loading source into the code editor', async () => {
    const { document } = await openMalformedPage('Project Editor');
    const source = loadingSource();
    if (source === null) throw new Error('The loading block took no typing');
    await userEvent.click(source);
    await userEvent.keyboard('{End} early');
    await waitFor(() => expect(blockSource(document)).toBe(`${BROKEN} early`));
    const content = await loadedSource();
    await waitFor(() => expect(content.textContent).toBe(`${BROKEN} early`));
  });

  test.each(STATES)(
    'opened in the $state with its code editor loaded offers editing: $edits',
    async ({ state, edits }) => {
      const { document } = await openMalformedPage(state);
      const content = await loadedSource();
      expect(content.getAttribute('contenteditable')).toBe(String(edits));
      expect(blockAffordances()).toEqual({
        deleteButton: edits,
        draggable: edits,
        dragHandle: edits,
      });
      await userEvent.click(content);
      await userEvent.keyboard('{End} typed');
      if (edits) {
        await waitFor(() => expect(blockSource(document)).toContain(' typed'));
        return;
      }
      await nextFrame();
      expect(blockSource(document)).toBe(BROKEN);
      expect(content.textContent).toBe(BROKEN);
      expect(screen.getByRole('textbox', { name: READ_ONLY_NAME })).toBe(content);
    },
  );

  test('with its code editor loaded follows a downgrade and an upgrade in place', async () => {
    const { document } = await openMalformedPage('Project Editor');
    const content = await loadedSource();
    expect(content.getAttribute('contenteditable')).toBe('true');
    act(() => workspaceBecomesReadOnly());
    await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('false'));
    expect(screen.getByRole('textbox', { name: READ_ONLY_NAME })).toBe(content);
    expect(blockAffordances()).toEqual({
      deleteButton: false,
      draggable: false,
      dragHandle: false,
    });
    await userEvent.click(content);
    await userEvent.keyboard('{End} refused');
    await nextFrame();
    expect(blockSource(document)).toBe(BROKEN);
    expect(content.textContent).toBe(BROKEN);
    act(() => workspaceBecomesEditable());
    await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('true'));
    expect(content.isConnected).toBe(true);
    expect(blockAffordances()).toEqual({ deleteButton: true, draggable: true, dragHandle: true });
    await userEvent.click(content);
    await userEvent.keyboard('{End} restored');
    await waitFor(() => expect(blockSource(document)).toContain(' restored'));
  });
});

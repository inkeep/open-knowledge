import { EditorView as SourceView } from '@codemirror/view';
import type {
  CloudAssetStatusEntry,
  CloudLocalRenderFile,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { Slice } from '@tiptap/pm/model';
import { AllSelection, TextSelection } from '@tiptap/pm/state';
import { Editor, EditorContent } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  DESKTOP_CLOUD_BRAIN_URL,
  DESKTOP_CLOUD_PATH_DOWNLOAD,
  type DesktopCloudHost,
  installDesktopCloudHost,
  LOCAL_RENDER_PREFIX,
} from '@/lib/desktop-cloud-host.test-helper';
import { useLocalRenderFile } from '@/lib/local-render';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

const listing = pageListDouble();

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => listing,
}));

const { createEditorClipboard } = await import('./index.ts');
const { createSourceClipboardExtension } = await import('./source-clipboard.ts');
const { OK_INTERNAL_CLIPBOARD_MIME } = await import('./comment-scrub.ts');
const { resetPasteFailureThrottle } = await import('./paste-failure-toast.ts');
const { sharedExtensions } = await import('../extensions/shared');

const PAGE_LINK = `${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=docs%2Fshot.png`;
const LOCAL_URL = `${LOCAL_RENDER_PREFIX}staging/docs/shot.png`;
const FOREIGN_URL = 'ok-local-asset://ffffffffffffffffffffffffffffffff/staging/docs/other.png';
const SCHEME = /ok-local-asset/i;
const WAITING: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: 'docs/shot.png',
  root: 'staging',
  status: { kind: 'waiting-for-connection' },
};
const markdown = new MarkdownManager({ extensions: coreExtensions });

let host: DesktopCloudHost | null = null;
let stagedEditor: Editor | null = null;
let toastErrors: MockInstance<typeof toast.show>;

beforeEach(({ onTestFinished, signal }) => {
  toastErrors = vi.spyOn(toast, 'show');
  const keepDesktopImageSource = (event: Event) => {
    if (
      event.target instanceof HTMLImageElement &&
      event.target.getAttribute('src') === LOCAL_URL
    ) {
      event.stopPropagation();
    }
  };
  document.addEventListener('error', keepDesktopImageSource, { capture: true, signal });
  onTestFinished(() => document.removeEventListener('error', keepDesktopImageSource, true));
});

afterEach(() => {
  stagedEditor?.destroy();
  stagedEditor = null;
  cleanup();
  host?.uninstall();
  host = null;
  vi.restoreAllMocks();
  resetPasteFailureThrottle();
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = '';
});

class TransferStandIn {
  readonly #items = new Map<string, string>();
  readonly files = { length: 0 } as unknown as FileList;

  constructor(seed: Readonly<Record<string, string>> = {}) {
    for (const [type, value] of Object.entries(seed)) this.#items.set(type, value);
  }

  get types(): readonly string[] {
    return [...this.#items.keys()];
  }

  getData(type: string): string {
    return this.#items.get(type) ?? '';
  }

  setData(type: string, value: string): void {
    this.#items.set(type, value);
  }

  clearData(type?: string): void {
    if (type === undefined) this.#items.clear();
    else this.#items.delete(type);
  }

  everything(): string {
    return [...this.#items.values()].join('\n');
  }
}

function chromiumImageDrag(img: HTMLImageElement): TransferStandIn {
  return new TransferStandIn({ 'text/uri-list': img.src, 'text/html': img.outerHTML });
}

function dispatchWith(
  target: EventTarget,
  type: string,
  key: 'dataTransfer' | 'clipboardData',
  transfer: TransferStandIn,
): Event {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    [key]: transfer,
  });
  target.dispatchEvent(event);
  return event;
}

function stagedFile(): CloudLocalRenderFile {
  return { path: 'docs/shot.png', root: 'staging', url: LOCAL_URL };
}

function spacedFile(): CloudLocalRenderFile {
  return {
    path: 'docs/my shot (1).png',
    root: 'staging',
    url: `${LOCAL_RENDER_PREFIX}staging/docs/my%20shot%20(1).png`,
  };
}

function renderingFromDisk(): DesktopCloudHost {
  const installed = installDesktopCloudHost({ bound: false });
  Object.assign(window.okDesktop?.config ?? {}, { apiOrigin: DESKTOP_CLOUD_BRAIN_URL });
  installed.renderLocally({ prefix: LOCAL_RENDER_PREFIX, files: [stagedFile(), spacedFile()] });
  installed.seed([WAITING]);
  host = installed;
  return installed;
}

async function stagedImageInEditor(): Promise<{ editor: Editor; img: HTMLImageElement }> {
  renderingFromDisk();
  const clipboard = createEditorClipboard({});
  const editor = new Editor({
    extensions: sharedExtensions,
    editorProps: clipboard.editorProps,
  });
  stagedEditor = editor;
  clipboard.attach(editor.view);

  function Host() {
    const localFile = useLocalRenderFile('docs/shot.png');
    const [portalTarget] = useState(() => document.createElement('div'));
    useEffect(() => {
      document.body.appendChild(portalTarget);
      return () => portalTarget.remove();
    }, [portalTarget]);
    useEffect(() => {
      if (localFile?.url !== LOCAL_URL) return;
      editor.commands.setContent(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Before ' },
                { type: 'image', attrs: { src: '/docs/shot.png', alt: 'shot' } },
              ],
            },
          ],
        },
        { emitUpdate: false },
      );
    }, [localFile]);
    return createPortal(<EditorContent editor={editor} />, portalTarget);
  }
  render(<Host />);
  await waitFor(() => expect(screen.getByAltText('shot').getAttribute('src')).toBe(LOCAL_URL));
  return { editor, img: screen.getByAltText('shot') as HTMLImageElement };
}

function documentOf(editor: Editor): string {
  return `${JSON.stringify(editor.getJSON())}\n${markdown.serialize(editor.getJSON())}`;
}

function caretAtEnd(editor: Editor): void {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
}

function dropInto(editor: Editor, transfer: TransferStandIn): boolean {
  const event = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
    dataTransfer: transfer,
  }) as unknown as DragEvent;
  return (
    editor.view.someProp('handleDrop', (handle) =>
      handle(editor.view, event, Slice.empty, false),
    ) === true
  );
}

function pasteInto(editor: Editor, transfer: TransferStandIn): void {
  dispatchWith(editor.view.dom, 'paste', 'clipboardData', transfer);
}

describe('dragging a file this window renders from disk', () => {
  test('from a page the user cannot edit, offers the file’s page link in every drag type, never the window’s local URL', async () => {
    const { editor, img } = await stagedImageInEditor();
    editor.setEditable(false);

    const transfer = chromiumImageDrag(img);
    expect(transfer.everything()).toMatch(SCHEME);
    dispatchWith(img, 'dragstart', 'dataTransfer', transfer);

    expect(transfer.getData('text/uri-list')).toBe(PAGE_LINK);
    expect(transfer.getData('text/html')).toContain(`src="${PAGE_LINK}"`);
    expect(transfer.everything()).not.toMatch(SCHEME);
  });

  test('dropped into the page from outside it, such as the zoomed image, adds the page link, never the local URL', async () => {
    const { editor } = await stagedImageInEditor();
    const zoomed = document.createElement('img');
    zoomed.src = LOCAL_URL;
    zoomed.alt = 'shot';
    document.body.append(zoomed);
    const transfer = chromiumImageDrag(zoomed);
    dispatchWith(zoomed, 'dragstart', 'dataTransfer', transfer);
    caretAtEnd(editor);

    expect(dropInto(editor, transfer)).toBe(true);

    expect(markdown.serialize(editor.getJSON())).toContain(`![shot](${PAGE_LINK})`);
    expect(documentOf(editor)).not.toMatch(SCHEME);
  });

  test('offers the page link from any element showing the local copy, such as the zoomed image', async () => {
    await stagedImageInEditor();
    const zoomed = document.createElement('img');
    zoomed.src = LOCAL_URL;
    document.body.append(zoomed);

    const transfer = chromiumImageDrag(zoomed);
    dispatchWith(zoomed, 'dragstart', 'dataTransfer', transfer);

    expect(transfer.getData('text/uri-list')).toBe(PAGE_LINK);
    expect(transfer.everything()).not.toMatch(SCHEME);
  });

  test('keeps a name that needs escaping escaped in the page link it offers', async () => {
    await stagedImageInEditor();
    const spaced = document.createElement('img');
    spaced.src = `${LOCAL_RENDER_PREFIX}staging/docs/my%20shot%20(1).png`;
    document.body.append(spaced);

    const transfer = chromiumImageDrag(spaced);
    dispatchWith(spaced, 'dragstart', 'dataTransfer', transfer);

    expect(transfer.getData('text/uri-list')).toBe(
      `${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=docs%2Fmy%20shot%20(1).png`,
    );
  });

  test('offers no local URL when the element that started the drag stops it from bubbling', async () => {
    const { editor, img } = await stagedImageInEditor();
    editor.setEditable(false);
    img.addEventListener('dragstart', (event) => event.stopPropagation());

    const transfer = chromiumImageDrag(img);
    dispatchWith(img, 'dragstart', 'dataTransfer', transfer);

    expect(transfer.getData('text/uri-list')).toBe(PAGE_LINK);
    expect(transfer.everything()).not.toMatch(SCHEME);
  });

  test('drops a local URL the window no longer knows instead of offering it', async () => {
    const { editor, img } = await stagedImageInEditor();
    editor.setEditable(false);

    const transfer = new TransferStandIn({
      'text/uri-list': FOREIGN_URL,
      'text/html': `<img src="${FOREIGN_URL}" alt="other">`,
    });
    dispatchWith(img, 'dragstart', 'dataTransfer', transfer);

    expect(transfer.types).toContain('text/html');
    expect(transfer.everything()).not.toMatch(SCHEME);
  });
});

describe('copying a page with a file this window renders from disk', () => {
  test.each(['copy', 'cut'] as const)('select-all %s carries the page link only', async (kind) => {
    const { editor } = await stagedImageInEditor();
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    const range = document.createRange();
    range.selectNodeContents(editor.view.dom);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    const clipboard = new TransferStandIn();
    const event = dispatchWith(editor.view.dom, kind, 'clipboardData', clipboard);

    expect(event.defaultPrevented).toBe(true);
    expect(clipboard.getData('text/html')).toContain('data-pm-slice');
    expect(clipboard.getData('text/plain')).toContain('![shot](/docs/shot.png)');
    expect(clipboard.getData('text/html')).toContain(`src="${PAGE_LINK}"`);
    expect(clipboard.everything()).not.toMatch(SCHEME);
  });

  test('a copy the editor does not handle, of a selection across the whole window, carries the page link only', async () => {
    const { editor } = await stagedImageInEditor();
    editor.setEditable(false);
    const range = document.createRange();
    range.selectNodeContents(document.body);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await waitFor(() => expect(selection?.toString()).toContain('Before'));

    const clipboard = new TransferStandIn();
    const event = dispatchWith(document.body, 'copy', 'clipboardData', clipboard);

    expect(event.defaultPrevented).toBe(true);
    expect(clipboard.getData('text/html')).toContain(`src="${PAGE_LINK}"`);
    expect(clipboard.getData('text/plain')).toContain('Before');
    expect(clipboard.everything()).not.toMatch(SCHEME);
  });

  test('a copy the editor does not handle, of nothing that renders from disk, keeps the browser’s copy', async () => {
    await stagedImageInEditor();
    const paragraph = document.createElement('p');
    paragraph.textContent = 'Elsewhere';
    document.body.append(paragraph);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    const clipboard = new TransferStandIn();
    const event = dispatchWith(paragraph, 'copy', 'clipboardData', clipboard);

    expect(event.defaultPrevented).toBe(false);
    expect(clipboard.types).toEqual([]);
  });
});

describe('content carrying a local URL arriving in the page', () => {
  test.each([
    ['text/html', `<p>Shot <img src="${FOREIGN_URL}" alt="other"></p>`],
    ['text/uri-list', FOREIGN_URL],
    ['text/plain', `![other](${FOREIGN_URL})`],
    ['text/x-gfm', `![other](${FOREIGN_URL})`],
    [OK_INTERNAL_CLIPBOARD_MIME, `![other](${FOREIGN_URL})`],
  ])('is refused when dropped with it in %s, and the person is told why', async (type, value) => {
    const { editor } = await stagedImageInEditor();
    caretAtEnd(editor);
    const before = documentOf(editor);

    expect(dropInto(editor, new TransferStandIn({ [type]: value }))).toBe(true);

    expect(documentOf(editor)).toBe(before);
    expect(toastErrors.mock.calls.filter(([notice]) => notice.tone === 'error')).toHaveLength(1);
  });

  test('is refused when pasted, written in any case, and the person is told why', async () => {
    const { editor } = await stagedImageInEditor();
    caretAtEnd(editor);
    const before = documentOf(editor);

    pasteInto(
      editor,
      new TransferStandIn({
        'text/plain': 'Shot',
        'text/html': `<p>Shot <img src="${FOREIGN_URL.toUpperCase()}"></p>`,
      }),
    );

    expect(documentOf(editor)).toBe(before);
    expect(toastErrors.mock.calls.filter(([notice]) => notice.tone === 'error')).toHaveLength(1);
  });

  test('content without one still pastes', async () => {
    const { editor } = await stagedImageInEditor();
    caretAtEnd(editor);

    pasteInto(editor, new TransferStandIn({ 'text/plain': 'After' }));

    expect(editor.getText()).toContain('After');
    expect(toastErrors.mock.calls.filter(([notice]) => notice.tone === 'error')).toHaveLength(0);
  });
});

describe('content carrying a local URL arriving in source mode', () => {
  function sourceView(): SourceView {
    const ydoc = new Y.Doc();
    const view = new SourceView({
      doc: 'Before',
      extensions: [
        createSourceClipboardExtension({
          ydoc,
          ytext: ydoc.getText('source'),
          documentPath: 'note',
        }),
      ],
      parent: document.body.appendChild(document.createElement('div')),
    });
    return view;
  }

  test.each([
    ['dropped', 'drop', 'dataTransfer'],
    ['pasted', 'paste', 'clipboardData'],
  ] as const)('is refused when %s, and the person is told why', (_label, type, key) => {
    const view = sourceView();

    const event = dispatchWith(
      view.contentDOM,
      type,
      key,
      new TransferStandIn({ 'text/plain': `![other](${FOREIGN_URL})`, Text: FOREIGN_URL }),
    );

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe('Before');
    expect(toastErrors.mock.calls.filter(([notice]) => notice.tone === 'error')).toHaveLength(1);
    view.destroy();
  });
});

expectPageListDoublesToConform('useOptionalPageList');

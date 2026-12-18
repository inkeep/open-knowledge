import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { OUTLINE_NAV_EVENT } from '@/components/OutlinePanel';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { REPEAT_ANCHOR_NAV_EVENT } from './anchor-navigation-event';
import { sharedExtensions } from './extensions/shared';

const originalUrl = window.location.href;
const DOC_NAME = 'hash-ladder-doc';
const DOC_PATH = storedDocumentPath('hash-ladder-doc.md');
const HANGUL_HEADING = '한국어';

interface MountedEditor {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}
let editorEntry: MountedEditor | null = null;

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

vi.mock('./DocumentContext', () => ({
  useOptionalDocumentContext: () => null,
  useDocumentContext: () => ({
    principal: null,
    activePath: DOC_NAME,
    recycleDocument: () => {},
    openTarget: () => {},
  }),
}));
let mounted: Promise<MountedEditor>;
vi.mock('./mount-promise', () => ({
  mountTiptapEditorPromise: () => mounted,
}));

const { TiptapEditor } = await import('./TiptapEditor');

function makeProvider(ydoc: Y.Doc): HocuspocusProvider {
  return {
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: DOC_NAME },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

describe('TiptapEditor deep-link hash ladder', () => {
  let host: HTMLElement;
  let portalTarget: HTMLElement;
  let scrollIntoView: MockInstance<Element['scrollIntoView']>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    portalTarget = document.createElement('div');
    document.body.appendChild(portalTarget);

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('source');
    ytext.insert(0, `# Target Heading\n\nbody\n\n# ${HANGUL_HEADING}\n\nmore`);
    const editor = new Editor({
      element: host,
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { level: 1 },
            content: [{ type: 'text', text: 'Target Heading' }],
          },
          { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
          {
            type: 'heading',
            attrs: { level: 1 },
            content: [{ type: 'text', text: HANGUL_HEADING }],
          },
          { type: 'paragraph', content: [{ type: 'text', text: 'more' }] },
        ],
      },
    });
    editorEntry = { editor, ydoc, ytext, provider: makeProvider(ydoc) };
    mounted = Promise.resolve(editorEntry);

    scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    window.history.replaceState(null, '', `#/${DOC_NAME}#target-heading`);
  });

  afterEach(() => {
    cleanup();
    editorEntry?.editor.destroy();
    editorEntry?.provider.awareness?.destroy();
    editorEntry?.ydoc.destroy();
    editorEntry = null;
    host.remove();
    portalTarget.remove();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', originalUrl);
  });

  function tree(isSourceMode: boolean) {
    const entry = editorEntry;
    if (!entry) throw new Error('editor entry not prepared');
    return (
      <Suspense fallback={null}>
        <TiptapEditor
          provider={entry.provider}
          isSourceMode={isSourceMode}
          portalTarget={portalTarget}
        />
      </Suspense>
    );
  }

  async function renderEditor(
    isSourceMode: boolean,
  ): Promise<ReturnType<typeof render> | undefined> {
    let result: ReturnType<typeof render> | undefined;
    await act(async () => {
      result = render(tree(isSourceMode));
    });
    return result;
  }

  function headingById(id: string): HTMLElement {
    const heading = editorEntry?.editor.view.dom.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (!heading) throw new Error(`no heading rendered with id ${id}`);
    return heading;
  }

  test('anchor id is present so the ladder has a target to find', () => {
    expect(editorEntry?.editor.view.dom.querySelector('#target-heading')).not.toBeNull();
  });

  test('scrolls the hash anchor into view in visual mode', async () => {
    await renderEditor(false);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  test('does not run the ladder while source mode is active', async () => {
    await renderEditor(true);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  test('picks the hash up on the flip back out of source mode', async () => {
    const result = await renderEditor(true);
    expect(scrollIntoView).not.toHaveBeenCalled();

    await act(async () => {
      result?.rerender(tree(false));
    });

    expect(scrollIntoView).toHaveBeenCalled();
  });

  test('an explicit outline URL is handled by the ordinal writer, not retried by the anchor ladder', async () => {
    window.history.replaceState(null, '', hashFromDocPath(DOC_PATH));
    await renderEditor(false);
    scrollIntoView.mockClear();
    await act(async () => {
      pushHashWithoutNavigation(hashFromDocPath(DOC_PATH, 'target-heading'), 'permanent');
      window.dispatchEvent(
        new CustomEvent(OUTLINE_NAV_EVENT, {
          detail: {
            documentPath: DOC_NAME,
            index: 0,
            slug: 'target-heading',
            occurrence: 0,
            mode: 'wysiwyg',
          },
        }),
      );
    });
    const ordinalCalls = scrollIntoView.mock.calls.length;
    expect(ordinalCalls).toBe(1);
    await act(async () => {
      editorEntry?.editor.commands.setTextSelection(1);
    });
    expect(scrollIntoView.mock.calls.length).toBe(ordinalCalls);
  });

  test('a decomposed-jamo hash anchor scrolls the heading whose id is composed', async () => {
    const composed = HANGUL_HEADING.normalize('NFC');
    const decomposed = HANGUL_HEADING.normalize('NFD');
    expect(decomposed).not.toBe(composed);
    window.history.replaceState(null, '', hashFromDocPath(DOC_PATH, decomposed));

    await renderEditor(false);

    expect(scrollIntoView.mock.contexts).toContain(headingById(composed));
    expect(scrollIntoView.mock.contexts).not.toContain(headingById('target-heading'));
  });

  test('the repeat-anchor event scrolls the heading the hash already names again', async () => {
    await renderEditor(false);
    const heading = headingById('target-heading');
    expect(scrollIntoView.mock.contexts).toContain(heading);
    scrollIntoView.mockClear();

    act(() => {
      window.dispatchEvent(new Event(REPEAT_ANCHOR_NAV_EVENT));
    });

    expect(scrollIntoView.mock.contexts).toEqual([heading]);
  });
});

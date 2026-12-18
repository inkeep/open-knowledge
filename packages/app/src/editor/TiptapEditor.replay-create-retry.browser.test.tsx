import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { StrictMode, Suspense, useEffect, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './extensions/shared';
import {
  beginExplicitRenameFocus,
  clearRenameFocusIdentity,
  publishRenameFocusIdentity,
  resolveExplicitRenameFocus,
} from './rename-focus-intent';
import {
  clearPendingWysiwygNavigationsForTest,
  peekPendingWysiwygNavigation,
  rememberPendingWysiwygNavigation,
} from './source-editor-navigation';

const DOC_NAME = 'replay-create-retry-doc';

interface MountedEditor {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}
let editorEntry: MountedEditor | null = null;

let viewReady = false;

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
vi.mock(import('./utils/get-editor-view'), async (importOriginal) => {
  const { getEditorView } = await importOriginal();
  return { getEditorView: (editor: Editor) => (viewReady ? getEditorView(editor) : undefined) };
});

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

describe('TiptapEditor source-to-WYSIWYG replay create retry', () => {
  let host: HTMLElement;
  let portalTarget: HTMLElement;

  beforeEach(() => {
    clearPendingWysiwygNavigationsForTest();
    clearRenameFocusIdentity();
    viewReady = false;
    host = document.createElement('div');
    document.body.appendChild(host);
    portalTarget = document.createElement('div');
    document.body.appendChild(portalTarget);

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('source');
    ytext.insert(0, '# Title\n\nbody');
    const editor = new Editor({
      element: host,
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
        ],
      },
    });
    editorEntry = { editor, ydoc, ytext, provider: makeProvider(ydoc) };
    mounted = Promise.resolve(editorEntry);
  });

  afterEach(() => {
    cleanup();
    editorEntry?.editor.destroy();
    editorEntry?.provider.awareness?.destroy();
    editorEntry?.ydoc.destroy();
    editorEntry = null;
    clearPendingWysiwygNavigationsForTest();
    clearRenameFocusIdentity();
    host.remove();
    portalTarget.remove();
  });

  async function renderVisual(): Promise<void> {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <TiptapEditor
            provider={editorEntry?.provider as HocuspocusProvider}
            isSourceMode={false}
            portalTarget={portalTarget}
          />
        </Suspense>,
      );
    });
  }

  test('consumes a queued landing only once the view finishes mounting', async () => {
    rememberPendingWysiwygNavigation(DOC_NAME, {
      kind: 'selection-offset',
      anchor: { space: 'source', blockIndex: 1, kind: 'paragraph', content: 'body' },
    });

    await renderVisual();
    expect(peekPendingWysiwygNavigation(DOC_NAME)).not.toBeNull();

    await act(async () => {
      viewReady = true;
      editorEntry?.editor.emit('create', { editor: editorEntry.editor });
      await Promise.resolve();
    });

    expect(peekPendingWysiwygNavigation(DOC_NAME)).toBeNull();
  });

  test('focuses the visible destination before a parent layout effect sends the first key', async () => {
    viewReady = true;
    publishRenameFocusIdentity({ documentPath: DOC_NAME, mode: 'wysiwyg' });
    beginExplicitRenameFocus(DOC_NAME);
    resolveExplicitRenameFocus([{ fromPath: DOC_NAME, toPath: DOC_NAME }]);
    let keyTarget: EventTarget | null = null;
    let passiveRan = false;
    const onKeyDown = (event: KeyboardEvent) => {
      keyTarget = event.target;
    };
    document.addEventListener('keydown', onKeyDown, true);

    function LayoutKeyProbe() {
      useLayoutEffect(() => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'x', bubbles: true }),
        );
        expect(passiveRan).toBe(false);
      }, []);
      useEffect(() => {
        passiveRan = true;
      }, []);
      return (
        <TiptapEditor
          provider={editorEntry?.provider as HocuspocusProvider}
          isSourceMode={false}
          portalTarget={portalTarget}
          canClaimRenameFocus
        />
      );
    }

    try {
      await act(async () => {
        render(
          <Suspense fallback={null}>
            <LayoutKeyProbe />
          </Suspense>,
        );
      });
      expect(keyTarget).toBe(editorEntry?.editor.view.dom);
    } finally {
      document.removeEventListener('keydown', onKeyDown, true);
    }
  });

  test('keeps the focused portal attached through a StrictMode layout-effect replay', async () => {
    viewReady = true;
    publishRenameFocusIdentity({ documentPath: DOC_NAME, mode: 'wysiwyg' });
    beginExplicitRenameFocus(DOC_NAME);
    resolveExplicitRenameFocus([{ fromPath: DOC_NAME, toPath: DOC_NAME }]);

    await act(async () => {
      render(
        <StrictMode>
          <Suspense fallback={null}>
            <TiptapEditor
              provider={editorEntry?.provider as HocuspocusProvider}
              isSourceMode={false}
              portalTarget={portalTarget}
              canClaimRenameFocus
            />
          </Suspense>
        </StrictMode>,
      );
    });

    expect(editorEntry?.editor.view.dom.isConnected).toBe(true);
    expect(document.activeElement).toBe(editorEntry?.editor.view.dom);
  });
});

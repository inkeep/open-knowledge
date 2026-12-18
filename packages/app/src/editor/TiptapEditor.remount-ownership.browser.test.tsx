import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Activity, Suspense } from 'react';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { __resetCacheForTests, mountTiptapEditor, type TiptapCacheEntry } from './editor-cache';
import { sharedExtensions } from './extensions/shared';
import { __resetMountPromiseCache } from './mount-promise';
import { TiptapEditor } from './TiptapEditor';

const DOC_NAME = 'remount-ownership-doc';

type DocumentContext = ReturnType<typeof import('./DocumentContext').useDocumentContext>;

vi.mock('./DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./DocumentContext')>()),
  useDocumentContext: () =>
    ({
      principal: null,
      activePath: DOC_NAME,
      recycleDocument: () => {},
      openTarget: () => {},
      systemProvider: null,
    }) satisfies Pick<
      DocumentContext,
      'principal' | 'activePath' | 'recycleDocument' | 'openTarget' | 'systemProvider'
    >,
}));

function makeProvider(ydoc: Y.Doc): HocuspocusProvider {
  return {
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: DOC_NAME },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

describe('TiptapEditor remount over one cached editor', () => {
  let portalTarget: HTMLElement;
  let entry: TiptapCacheEntry;

  beforeEach(() => {
    const construction = document.createElement('div');
    portalTarget = document.createElement('div');
    portalTarget.style.display = 'contents';
    const ydoc = new Y.Doc();
    const editor = new Editor({
      element: construction,
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Warm destination' }] }],
      },
    });
    entry = mountTiptapEditor({
      documentPath: DOC_NAME,
      container: construction,
      factory: () => ({
        editor,
        ydoc,
        ytext: ydoc.getText('source'),
        provider: makeProvider(ydoc),
      }),
    });
  });

  afterEach(() => {
    cleanup();
    __resetMountPromiseCache();
    __resetCacheForTests();
    entry.provider.awareness?.destroy();
    entry.ydoc.destroy();
  });

  function tree(mountKey: string, mode: 'visible' | 'hidden' = 'visible') {
    return (
      <PageListProvider enabled={false}>
        <TooltipProvider>
          <Activity mode={mode}>
            <Suspense fallback={null}>
              <TiptapEditor
                key={mountKey}
                provider={entry.provider}
                isSourceMode={false}
                portalTarget={portalTarget}
              />
            </Suspense>
          </Activity>
        </TooltipProvider>
      </PageListProvider>
    );
  }

  async function mount(key: string) {
    let view: ReturnType<typeof renderWithI18n> | undefined;
    await act(async () => {
      view = renderWithI18n(tree(key));
    });
    assert(view);
    await expect.element(page.getByText('Warm destination')).toBeVisible();
    return view;
  }

  function attachedEditorDom(): HTMLElement {
    return entry.editor.view.dom;
  }

  test('a keyed remount keeps the editor in the document and inside the portal target', async () => {
    const result = await mount('new-doc');
    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);

    await act(async () => {
      result.rerender(tree('listed-doc'));
    });

    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);
    expect(attachedEditorDom().closest('[data-ok-editor-parking]')).toBeNull();
  });

  test('hiding the Activity still parks the editor, and revealing it restores the editor', async () => {
    const result = await mount('doc');
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);

    await act(async () => {
      result.rerender(tree('doc', 'hidden'));
    });
    expect(attachedEditorDom().isConnected).toBe(false);
    expect(attachedEditorDom().closest('[data-ok-editor-parking]')).not.toBeNull();

    await act(async () => {
      result.rerender(tree('doc'));
    });
    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);
  });
});

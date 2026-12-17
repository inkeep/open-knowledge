// @vitest-environment jsdom

import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Activity, Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { __resetCacheForTests, mountTiptapEditor, type TiptapCacheEntry } from './editor-cache';
import { sharedExtensions } from './extensions/shared';

const DOC_NAME = 'remount-ownership-doc';

let entryPromise: Promise<TiptapCacheEntry> | null = null;

vi.doMock('./DocumentContext', () => ({
  useDocumentContext: () => ({
    principal: null,
    activePath: DOC_NAME,
    recycleDocument: () => {},
    openTarget: () => {},
  }),
}));
vi.doMock('../presence/identity', () => ({
  useIdentity: () => ({ name: 'Tester', color: '#336699' }),
}));
vi.doMock('./mount-promise', () => ({
  mountTiptapEditorPromise: () => entryPromise,
}));
vi.doMock('./bubble-menu/BubbleMenuBar', () => ({ BubbleMenuBar: () => <div /> }));
vi.doMock('./table-controls/TableCellHandles', () => ({ TableCellHandles: () => <div /> }));
vi.doMock('@/components/editor/SelectionAnnouncer', () => ({
  SelectionAnnouncer: () => <div />,
}));
vi.doMock('./interaction-layer', () => ({ InteractionLayerView: () => <div /> }));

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

describe('TiptapEditor remount over one cached editor', () => {
  let construction: HTMLElement;
  let portalTarget: HTMLElement;
  let entry: TiptapCacheEntry;

  beforeEach(() => {
    construction = document.createElement('div');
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
    entryPromise = Promise.resolve(entry);
  });

  afterEach(() => {
    cleanup();
    entry.editor.destroy();
    __resetCacheForTests();
    entryPromise = null;
  });

  function tree(mountKey: string, mode: 'visible' | 'hidden' = 'visible') {
    return (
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
    );
  }

  function attachedEditorDom(): HTMLElement {
    return entry.editor.view.dom;
  }

  test('a keyed remount keeps the editor in the document and inside the portal target', async () => {
    let result: ReturnType<typeof render> | undefined;
    await act(async () => {
      result = render(tree('new-doc'));
    });
    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);

    await act(async () => {
      result?.rerender(tree('listed-doc'));
    });

    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);
    expect(attachedEditorDom().closest('[data-ok-editor-parking]')).toBeNull();
  });

  test('hiding the Activity still parks the editor, and revealing it restores the editor', async () => {
    let result: ReturnType<typeof render> | undefined;
    await act(async () => {
      result = render(tree('doc'));
    });
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);

    await act(async () => {
      result?.rerender(tree('doc', 'hidden'));
    });
    expect(attachedEditorDom().isConnected).toBe(false);

    await act(async () => {
      result?.rerender(tree('doc'));
    });
    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);
  });
});

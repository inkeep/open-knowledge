import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test, vi } from 'vitest';
import { isManagedHashHistoryState } from '@/lib/doc-hash';
import {
  parseThisWindowSidebarDragPayload,
  type SidebarDragPayload,
  type ThisWindowSidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import {
  openSidebarDropPayload,
  type SidebarOpenTarget,
  sidebarDropReference,
} from './sidebar-drop';

describe('openSidebarDropPayload', () => {
  test('opens sidebar payloads permanently, preserves blank intent, and pushes the hash directly', () => {
    const restoreWindow = installFakeWindow({
      hash: '#/old',
      pathname: '/app',
      search: '?workspace=ok',
    });
    const openTarget = vi.fn(
      (_target: Parameters<SidebarOpenTarget>[0], _options: Parameters<SidebarOpenTarget>[1]) => {},
    );
    try {
      openSidebarDropPayload(
        {
          v: 2,
          kind: 'doc',
          docName: 'notes/Intro',
          path: storedDocumentPath('notes/Intro.md'),
          size: null,
        },
        openTarget,
        true,
      );
    } finally {
      restoreWindow();
    }

    expect(openTarget).toHaveBeenCalledWith(
      { kind: 'doc', target: 'notes/Intro', docName: 'notes/Intro' },
      { disposition: 'permanent', consumeActiveNewTab: true },
    );
    expect(fakePushState).toHaveBeenCalledWith(
      expect.anything(),
      '',
      '/app?workspace=ok#/notes/Intro.md',
    );
    expect(isManagedHashHistoryState(fakePushState.mock.calls[0]?.[0])).toBe(true);
  });
});

describe('sidebarDropReference', () => {
  test('a Markdown page drag references the page by its doc name', () => {
    expect(
      sidebarDropReference(
        writtenInThisWindow({
          v: 2,
          kind: 'doc',
          docName: 'notes/Intro',
          path: storedDocumentPath('notes/Intro.md'),
          size: null,
        }),
      ),
    ).toEqual({ kind: 'page', docName: 'notes/Intro' });
  });

  test('a non-Markdown document drag references its file path', () => {
    for (const docName of ['diagrams/flow.mmd', 'boards/plan.excalidraw', 'data/config.json']) {
      expect(
        sidebarDropReference(
          writtenInThisWindow({
            v: 2,
            kind: 'doc',
            docName,
            path: storedDocumentPath(docName),
            size: 12,
          }),
        ),
      ).toEqual({ kind: 'file', path: docName });
    }
  });

  test('an asset drag references its asset path', () => {
    expect(
      sidebarDropReference(
        writtenInThisWindow({
          v: 2,
          kind: 'asset',
          assetPath: 'assets/photo.png',
          mediaKind: 'image',
        }),
      ),
    ).toEqual({ kind: 'file', path: 'assets/photo.png' });
  });

  test('a folder drag has nothing to insert', () => {
    expect(
      sidebarDropReference(writtenInThisWindow({ v: 2, kind: 'folder', folderPath: 'notes' })),
    ).toBeNull();
  });

  test('a page or file whose name has any line break has nothing to insert', () => {
    const payloads: SidebarDragPayload[] = [
      {
        v: 2,
        kind: 'doc',
        docName: 'notes/a\nb',
        path: storedDocumentPath('notes/a\nb.md'),
        size: null,
      },
      {
        v: 2,
        kind: 'doc',
        docName: 'notes/a\rb',
        path: storedDocumentPath('notes/a\rb.md'),
        size: null,
      },
      {
        v: 2,
        kind: 'doc',
        docName: 'diagrams/a\nb.mmd',
        path: storedDocumentPath('diagrams/a\nb.mmd'),
        size: 1,
      },
      { v: 2, kind: 'asset', assetPath: 'assets/a\nb.png', mediaKind: 'image' },
      { v: 2, kind: 'asset', assetPath: 'assets/a\rb.pdf', mediaKind: 'pdf' },
    ];
    for (const payload of payloads) {
      expect(sidebarDropReference(writtenInThisWindow(payload))).toBeNull();
    }
  });
});

let fakePushState = vi.fn((_state: unknown, _unused: string, _url: string) => {});

function installFakeWindow(location: {
  hash: string;
  pathname: string;
  search: string;
}): () => void {
  fakePushState = vi.fn((_state: unknown, _unused: string, _url: string) => {});
  const global = globalThis as { window?: unknown };
  const previous = global.window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location,
      history: {
        pushState: fakePushState,
      },
      dispatchEvent: () => true,
    },
  });
  return () => {
    if (previous === undefined) {
      delete global.window;
      return;
    }
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previous });
  };
}

function writtenInThisWindow(payload: SidebarDragPayload): ThisWindowSidebarDragPayload {
  const data = new Map<string, string>();
  const transfer = {
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => {
      data.set(type, value);
    },
    getData: (type: string) => data.get(type) ?? '',
  };
  writeSidebarDragPayload(transfer, payload);
  const written = parseThisWindowSidebarDragPayload(transfer);
  if (!written) throw new Error('this window must read back the payload its sidebar wrote');
  return written;
}

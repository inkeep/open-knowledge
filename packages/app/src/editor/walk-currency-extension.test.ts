import { randomUUID } from 'node:crypto';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Editor, Extension, getSchema } from '@tiptap/core';
import { Plugin, type PluginKey } from '@tiptap/pm/state';
import { initProseMirrorDoc, ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { __resetCacheForTests, evictTiptapEditor } from './editor-cache';
import { sharedExtensions } from './extensions/shared';
import {
  __resetMountPromiseCache,
  invalidateMountPromise,
  mountTiptapEditorPromise,
} from './mount-promise';
import { buildExtensionList, buildPatternDConstructorOptions } from './TiptapEditor';
import { walkCurrencyExtension } from './walk-currency-extension';
import {
  appendToFirstParagraph,
  fakeClipboard,
  flushMicrotasksAndTimers,
  installDomGlobals,
  seedFragmentParagraph,
} from './walk-currency-test-harness';

let restoreDomGlobals: (() => void) | null = null;

beforeAll(() => {
  restoreDomGlobals = installDomGlobals();
});

afterAll(() => {
  restoreDomGlobals?.();
  restoreDomGlobals = null;
});

afterEach(() => {
  __resetMountPromiseCache();
  __resetCacheForTests();
});

function makeProvider(documentPath: string): {
  ydoc: Y.Doc;
  fragment: Y.XmlFragment;
  awareness: Awareness;
  provider: HocuspocusProvider;
  cleanup: () => void;
} {
  const ydoc = new Y.Doc();
  seedFragmentParagraph(ydoc, 'hello world');
  const fragment = ydoc.getXmlFragment('default');
  const awareness = new Awareness(ydoc);
  const provider = {
    document: ydoc,
    configuration: { name: documentPath },
    awareness,
  } as unknown as HocuspocusProvider;
  return {
    ydoc,
    fragment,
    awareness,
    provider,
    cleanup: () => {
      awareness.destroy();
      ydoc.destroy();
    },
  };
}

function deepObserverCount(fragment: Y.XmlFragment): number {
  return (fragment as unknown as { _dEH: { l: unknown[] } })._dEH.l.length;
}

function createYSyncStandIn(binding?: Record<string, unknown>): Plugin {
  return new Plugin({
    key: ySyncPluginKey as unknown as PluginKey,
    state: {
      init: () => ({
        snapshot: null,
        prevSnapshot: null,
        isChangeOrigin: false,
        ...(binding ? { binding } : {}),
      }),
      apply: (_tr, pluginState) => pluginState,
    },
  });
}

function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(String(args[0]));
  };
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

describe('disarm branch', () => {
  function mountStaleWithStandIn(documentPath: string, binding?: Record<string, unknown>): Editor {
    const ydoc = new Y.Doc();
    seedFragmentParagraph(ydoc, 'hello world');
    const fragment = ydoc.getXmlFragment('default');
    const editor = new Editor({
      element: null,
      extensions: [
        ...sharedExtensions,
        Extension.create({
          name: 'ySyncStandIn',
          addProseMirrorPlugins() {
            return [createYSyncStandIn(binding)];
          },
        }),
        walkCurrencyExtension({ fragment, documentPath }),
      ],
    });
    ydoc.transact(() => appendToFirstParagraph(fragment, ' GAPEDIT'));
    editor.mount(document.createElement('div'));
    return editor;
  }

  test('a missing ySync binding disarms loudly, not silently, and leaves the editor usable', () => {
    const documentPath = `disarm-no-binding-${randomUUID()}.md`;
    const { result: editor, warnings } = captureWarnings(() => mountStaleWithStandIn(documentPath));
    try {
      expect(
        warnings.some((w) => w.includes('no ySync binding') && w.includes('stale pre-warm')),
      ).toBe(true);
      const before = editor.state.doc.textContent;
      editor.view.dispatch(editor.state.tr.insertText('x', 1));
      expect(editor.state.doc.textContent).not.toBe(before);
    } finally {
      editor.destroy();
    }
  });

  test('a binding without _forceRerender disarms loudly, not silently, and leaves the editor usable', () => {
    const documentPath = `disarm-no-rerender-${randomUUID()}.md`;
    const { result: editor, warnings } = captureWarnings(() =>
      mountStaleWithStandIn(documentPath, {}),
    );
    try {
      expect(
        warnings.some((w) => w.includes('no _forceRerender') && w.includes('stale pre-warm')),
      ).toBe(true);
      const before = editor.state.doc.textContent;
      editor.view.dispatch(editor.state.tr.insertText('x', 1));
      expect(editor.state.doc.textContent).not.toBe(before);
    } finally {
      editor.destroy();
    }
  });
});

describe('never-mounted cleanup', () => {
  test('invalidating the mount during the yield window destroys the pre-mount editor and unhooks the observer', async () => {
    const documentPath = `never-mounted-${randomUUID()}.md`;
    const { fragment, provider, cleanup } = makeProvider(documentPath);
    try {
      const baseline = deepObserverCount(fragment);
      let constructedEditor: Editor | null = null;

      const construct = () => {
        const ctorStart = performance.now();
        const editor = new Editor(
          buildPatternDConstructorOptions({ provider, clipboard: fakeClipboard, ctorStart }),
        );
        constructedEditor = editor;
        queueMicrotask(() => {
          invalidateMountPromise(documentPath);
        });
        return {
          editor,
          ydoc: provider.document,
          ytext: provider.document.getText('source'),
          provider,
        };
      };

      void mountTiptapEditorPromise({
        documentPath,
        mountId: randomUUID(),
        construct,
        sizeStats: { viewCount: 0, bytes: provider.document.getText('source').length },
      });
      await flushMicrotasksAndTimers();

      const editor = constructedEditor as unknown as Editor | null;
      expect(editor).not.toBeNull();
      expect((editor as Editor).isDestroyed).toBe(true);
      expect(deepObserverCount(fragment)).toBe(baseline);

      provider.document.transact(() => appendToFirstParagraph(fragment, ' AFTER-DESTROY'));
      await flushMicrotasksAndTimers();
      expect(deepObserverCount(fragment)).toBe(baseline);
    } finally {
      cleanup();
    }
  });
});

describe('non-stale fast path', () => {
  test('a quiet construct→mount gap triggers no rerender and the prebuilt mapping survives into the binding', async () => {
    const documentPath = `quiet-gap-${randomUUID()}.md`;
    const { fragment, provider, cleanup } = makeProvider(documentPath);
    try {
      let prebuiltMapping: Map<unknown, unknown> | null = null;
      let prebuiltParagraphNode: unknown = null;
      const yParagraph = fragment.get(0);
      const rerenderTransactions: unknown[] = [];

      const construct = () => {
        const ctorStart = performance.now();
        const opts = buildPatternDConstructorOptions({
          provider,
          clipboard: fakeClipboard,
          ctorStart,
        });
        const collaboration = opts.extensions?.find((ext) => ext.name === 'collaboration') as
          | { options?: { ySyncOptions?: { mapping?: Map<unknown, unknown> } } }
          | undefined;
        const editor = new Editor(opts);
        prebuiltMapping = collaboration?.options?.ySyncOptions?.mapping ?? null;
        prebuiltParagraphNode = prebuiltMapping?.get(yParagraph) ?? null;
        editor.on('transaction', ({ transaction }) => {
          const meta = transaction.getMeta(ySyncPluginKey) as
            | { isChangeOrigin?: boolean }
            | undefined;
          if (meta?.isChangeOrigin === true) rerenderTransactions.push(meta);
        });
        return {
          editor,
          ydoc: provider.document,
          ytext: provider.document.getText('source'),
          provider,
        };
      };

      const entry = await mountTiptapEditorPromise({
        documentPath,
        mountId: randomUUID(),
        construct,
        sizeStats: { viewCount: 0, bytes: provider.document.getText('source').length },
      });
      await flushMicrotasksAndTimers();

      expect(rerenderTransactions).toHaveLength(0);
      const syncState = ySyncPluginKey.getState(entry.editor.state) as {
        binding?: { mapping?: Map<unknown, unknown> };
      };
      expect(prebuiltMapping).not.toBeNull();
      expect(prebuiltParagraphNode).not.toBeNull();
      expect(syncState.binding?.mapping).toBe(prebuiltMapping as unknown as Map<unknown, unknown>);
      expect((prebuiltMapping as unknown as Map<unknown, unknown>).get(yParagraph)).toBe(
        prebuiltParagraphNode,
      );
      expect(entry.editor.state.doc.textContent).toContain('hello world');
    } finally {
      evictTiptapEditor(documentPath, 'closed');
      cleanup();
    }
  });
});

describe('wiring arms', () => {
  test('docName-aware render extensions receive the provider document name synchronously', () => {
    const documentPath = `nested/image-matrix-${randomUUID()}.md`;
    const { provider, cleanup } = makeProvider(documentPath);
    try {
      const extensions = buildExtensionList({
        provider,
        clipboard: fakeClipboard,
        ctorStart: 0,
      });
      const configured = new Map(
        extensions
          .filter((extension) =>
            [
              'link',
              'wikiLink',
              'jsxComponent',
              'jsxInline',
              'imageReference',
              'sidebarDropInsert',
            ].includes(extension.name),
          )
          .map((extension) => [
            extension.name,
            (extension.options as { documentPath?: unknown }).documentPath,
          ]),
      );

      expect(configured).toEqual(
        new Map([
          ['link', documentPath],
          ['wikiLink', documentPath],
          ['jsxComponent', documentPath],
          ['jsxInline', documentPath],
          ['imageReference', documentPath],
          ['sidebarDropInsert', documentPath],
        ]),
      );
      expect(extensions.some((extension) => extension.name === 'collaborationCursor')).toBe(true);
      expect(
        extensions.some((extension) => extension.name === 'crossModeCollaborationCursor'),
      ).toBe(false);
    } finally {
      cleanup();
    }
  });

  test('no prebuiltMapping → walk-currency extension absent from the extension list', () => {
    const { provider, cleanup } = makeProvider(`wiring-negative-${randomUUID()}`);
    try {
      const extensions = buildExtensionList({
        provider,
        clipboard: fakeClipboard,
        ctorStart: 0,
      });
      expect(extensions.some((ext) => ext.name === 'walkCurrency')).toBe(false);
    } finally {
      cleanup();
    }
  });

  test('prebuiltMapping supplied → walk-currency extension present (and in the Pattern D options)', () => {
    const { fragment, provider, cleanup } = makeProvider(`wiring-positive-${randomUUID()}`);
    try {
      const baseExtensions = buildExtensionList({
        provider,
        clipboard: fakeClipboard,
        ctorStart: 0,
      });
      const { mapping } = initProseMirrorDoc(fragment, getSchema(baseExtensions));
      const extensions = buildExtensionList({
        provider,
        clipboard: fakeClipboard,
        ctorStart: 0,
        prebuiltMapping: mapping,
      });
      expect(extensions.some((ext) => ext.name === 'walkCurrency')).toBe(true);

      const opts = buildPatternDConstructorOptions({
        provider,
        clipboard: fakeClipboard,
        ctorStart: 0,
      });
      expect(opts.extensions?.some((ext) => ext.name === 'walkCurrency')).toBe(true);
    } finally {
      cleanup();
    }
  });
});

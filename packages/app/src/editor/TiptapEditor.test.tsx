import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { markReadOnlyDocumentProvider } from './read-only-document';
import { buildPatternDConstructorOptions } from './TiptapEditor';
import {
  buildSeededPatternDProvider,
  fakeClipboard,
  installDomGlobals,
} from './walk-currency-test-harness';

let restoreDomGlobals: (() => void) | null = null;

beforeAll(() => {
  restoreDomGlobals = installDomGlobals();
});

afterAll(() => {
  restoreDomGlobals?.();
  restoreDomGlobals = null;
});

describe('buildPatternDConstructorOptions', () => {
  function makeFakeProvider(): HocuspocusProvider {
    const ydoc = new Y.Doc();
    return {
      document: ydoc,
      configuration: { name: 'test-doc' },
      awareness: undefined,
    } as unknown as HocuspocusProvider;
  }

  test('a file Viewer uses the normal visual editor but cannot change its document', () => {
    const { provider, cleanup } = buildSeededPatternDProvider('viewer-visual');
    markReadOnlyDocumentProvider(provider);
    const editor = new Editor(
      buildPatternDConstructorOptions({ provider, clipboard: fakeClipboard, ctorStart: 0 }),
    );
    const host = document.createElement('div');
    document.body.append(host);
    editor.mount(host);
    try {
      const before = editor.state.doc.textContent;
      expect(before).toContain('hello world');
      expect(editor.isEditable).toBe(false);
      editor.commands.insertContent('not allowed');
      expect(editor.state.doc.textContent).toBe(before);
      const remote = new Y.Doc();
      Y.applyUpdate(remote, Y.encodeStateAsUpdate(provider.document));
      const paragraph = remote.getXmlFragment('default').get(0);
      if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected paragraph');
      const text = paragraph.get(0);
      if (!(text instanceof Y.XmlText)) throw new Error('Expected text');
      text.insert(0, 'Live ');
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(remote), provider);
      expect(editor.state.doc.textContent).toBe(`Live ${before}`);
      editor.commands.insertContent('still not allowed');
      expect(editor.state.doc.textContent).toBe(`Live ${before}`);
      remote.destroy();
    } finally {
      editor.destroy();
      host.remove();
      cleanup();
    }
  });

  test('always passes element: null explicitly (1-way door regression guard)', () => {
    const opts = buildPatternDConstructorOptions({
      provider: makeFakeProvider(),
      clipboard: fakeClipboard,
      ctorStart: 0,
    });
    expect(opts.element).toBeNull();
    expect('element' in opts).toBe(true);
    expect(opts.element).not.toBeUndefined();
  });

  function buildSeededOptions() {
    const { provider, cleanup } = buildSeededPatternDProvider('tiptap-editor-pins');
    const options = buildPatternDConstructorOptions({
      provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    });
    const collaboration = options.extensions?.find((ext) => ext.name === 'collaboration') as
      | {
          options?: {
            ySyncOptions?: { mapping?: Map<unknown, ProseMirrorNode | ProseMirrorNode[]> };
          };
        }
      | undefined;
    const handedMapping = collaboration?.options?.ySyncOptions?.mapping;
    if (!(handedMapping instanceof Map)) {
      throw new Error('expected the options to hand a Map via ySyncOptions.mapping');
    }
    return { options, handedMapping, cleanup };
  }

  test('the construct-time walk injects the walked fragment content into the editor state (Q21 pre-warm)', () => {
    const { options, cleanup } = buildSeededOptions();
    let editor: Editor | null = null;
    try {
      editor = new Editor(options);
      expect(editor.state.doc.textContent).toContain('hello world');
    } finally {
      editor?.destroy();
      cleanup();
    }
  });

  test('ySyncOptions.mapping is the options-handed Map instance, populated in place by construction', () => {
    const { options, handedMapping, cleanup } = buildSeededOptions();
    let editor: Editor | null = null;
    try {
      expect(handedMapping.size).toBe(0);
      editor = new Editor(options);
      expect(handedMapping.size).toBeGreaterThanOrEqual(1);
    } finally {
      editor?.destroy();
      cleanup();
    }
  });

  test('every mapping node belongs to the constructed editor schema instance (schema affinity)', () => {
    const { options, handedMapping, cleanup } = buildSeededOptions();
    let editor: Editor | null = null;
    try {
      editor = new Editor(options);
      const nodes = [...handedMapping.values()].flatMap((value) =>
        Array.isArray(value) ? value : [value],
      );
      expect(nodes.length).toBeGreaterThanOrEqual(1);
      for (const node of nodes) {
        expect(node.type.schema).toBe(editor.schema);
      }
    } finally {
      editor?.destroy();
      cleanup();
    }
  });
});

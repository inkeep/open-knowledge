import { EditorState, NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type BlockSelection,
  deriveBlockSelection,
  SELECTION_ORIGIN_META_KEY,
  selectionStatePluginKey,
} from '../../src/editor/extensions/selection-state-plugin';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  schema,
  type TestServer,
} from './test-harness';

const EMPTY: BlockSelection = {
  selectedBlockId: null,
  ancestorChain: [],
  selectionOrigin: 'programmatic',
  isDragging: false,
  rangeEncompassedBlockIds: new Set<string>(),
};

function makeStubPlugin() {
  return new Plugin<BlockSelection>({
    key: selectionStatePluginKey,
    state: {
      init: (_c, s) => deriveBlockSelection(s, EMPTY),
      apply: (tr, prev, _o, newState) => {
        const metaOrigin = tr.getMeta(SELECTION_ORIGIN_META_KEY);
        return deriveBlockSelection(newState, prev, {
          origin: metaOrigin ?? prev.selectionOrigin,
        });
      },
    },
  });
}

function fragmentToEditorState(fragment: import('yjs').XmlFragment): EditorState {
  const doc = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  return EditorState.create({ doc, plugins: [makeStubPlugin()] });
}

function findJsxComponentPos(state: EditorState, componentName: string): number {
  let found = -1;
  state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (
      node.type.name === 'jsxComponent' &&
      (node.attrs.componentName as string) === componentName
    ) {
      found = pos;
      return false;
    }
    return true;
  });
  return found;
}

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 200 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('SelectionStatePlugin integration', () => {
  test('T1: top-level NodeSelection on a 5-pack descriptor produces single-entry ancestorChain', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '<Callout type="note" title="Hello" />\n', {
        position: 'replace',
        documentPath: client.documentPath,
      });
      await awaitConvergedServerText(server, client);

      const editorState = fragmentToEditorState(client.fragment);
      const pos = findJsxComponentPos(editorState, 'Callout');
      expect(pos).toBeGreaterThanOrEqual(0);

      const withSelection = editorState.apply(
        editorState.tr.setSelection(NodeSelection.create(editorState.doc, pos)),
      );
      const sel = selectionStatePluginKey.getState(withSelection);
      expect(sel?.selectedBlockId).not.toBeNull();
      expect(sel?.ancestorChain).toHaveLength(1);
      expect(sel?.ancestorChain[0].componentName).toBe('Callout');

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('T2: nested Callout<Accordion> — ancestorChain reflects outer→inner order', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(
        server.port,
        '<Callout type="note">\n  <Accordion title="Inner" />\n</Callout>\n',
        {
          position: 'replace',
          documentPath: client.documentPath,
        },
      );
      await awaitConvergedServerText(server, client);

      const editorState = fragmentToEditorState(client.fragment);
      const innerPos = findJsxComponentPos(editorState, 'Accordion');
      expect(innerPos).toBeGreaterThanOrEqual(0);

      const withSelection = editorState.apply(
        editorState.tr.setSelection(NodeSelection.create(editorState.doc, innerPos)),
      );
      const sel = selectionStatePluginKey.getState(withSelection);
      expect(sel?.ancestorChain).toHaveLength(2);
      expect(sel?.ancestorChain[0].componentName).toBe('Callout');
      expect(sel?.ancestorChain[1].componentName).toBe('Accordion');
      expect(sel?.selectedBlockId).toBe(sel?.ancestorChain[1].bridgeId);

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('T3: delete-selection transitions state to empty ancestorChain', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '<Callout type="note" title="Delete me" />\n', {
        position: 'replace',
        documentPath: client.documentPath,
      });
      await awaitConvergedServerText(server, client);

      const editorState = fragmentToEditorState(client.fragment);
      const cardPos = findJsxComponentPos(editorState, 'Callout');
      expect(cardPos).toBeGreaterThanOrEqual(0);

      const withSelection = editorState.apply(
        editorState.tr.setSelection(NodeSelection.create(editorState.doc, cardPos)),
      );
      expect(selectionStatePluginKey.getState(withSelection)?.selectedBlockId).not.toBeNull();

      const afterDelete = withSelection.apply(withSelection.tr.deleteSelection());
      const sel = selectionStatePluginKey.getState(afterDelete);
      expect(sel?.selectedBlockId).toBeNull();
      expect(sel?.ancestorChain).toEqual([]);

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('T4: TextSelection inside a jsxComponent maps to innermost jsx ancestor', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '<Callout type="info">\n\nbody text\n\n</Callout>\n', {
        position: 'replace',
        documentPath: client.documentPath,
      });
      await awaitConvergedServerText(server, client);

      const editorState = fragmentToEditorState(client.fragment);
      const calloutPos = findJsxComponentPos(editorState, 'Callout');
      expect(calloutPos).toBeGreaterThanOrEqual(0);

      const textPos = calloutPos + 2;
      const withSelection = editorState.apply(
        editorState.tr.setSelection(TextSelection.create(editorState.doc, textPos)),
      );
      const sel = selectionStatePluginKey.getState(withSelection);
      expect(sel?.ancestorChain).toHaveLength(1);
      expect(sel?.ancestorChain[0].componentName).toBe('Callout');

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('T5: SELECTION_ORIGIN_META_KEY override stamps selectionOrigin programmatic', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '<Callout type="note" title="Meta test" />\n', {
        position: 'replace',
        documentPath: client.documentPath,
      });
      await awaitConvergedServerText(server, client);

      const editorState = fragmentToEditorState(client.fragment);
      const pos = findJsxComponentPos(editorState, 'Callout');
      expect(pos).toBeGreaterThanOrEqual(0);

      const tr = editorState.tr
        .setSelection(NodeSelection.create(editorState.doc, pos))
        .setMeta(SELECTION_ORIGIN_META_KEY, 'programmatic');
      const withSelection = editorState.apply(tr);
      const sel = selectionStatePluginKey.getState(withSelection);
      expect(sel?.selectionOrigin).toBe('programmatic');

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

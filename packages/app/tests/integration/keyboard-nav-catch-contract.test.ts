import { getParseHealth, resetParseHealth, sharedExtensions } from '@inkeep/openknowledge-core';
import { type Editor, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, type Selection, TextSelection } from '@tiptap/pm/state';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { KeyboardNav } from '../../src/editor/block-ux/keyboard-nav.ts';

type Shortcut = (props: { editor: Editor }) => boolean;

const schema = getSchema(sharedExtensions);
const shortcuts = (
  KeyboardNav.config.addKeyboardShortcuts as unknown as () => Record<string, Shortcut>
)();

const p = (text: string) => schema.nodes.paragraph.create(null, schema.text(text));
const jsx = (...children: PmNode[]) => schema.nodes.jsxComponent.create(null, children);
const doc = (...children: PmNode[]) => schema.nodes.doc.create(null, children);

function editorThatFailsToDispatch(
  docNode: PmNode,
  select: (d: PmNode) => Selection,
  error: Error,
): Editor {
  const state = EditorState.create({ doc: docNode, selection: select(docNode) });
  return {
    state,
    view: {
      endOfTextblock: () => true,
      dispatch: () => {
        throw error;
      },
    },
  } as unknown as Editor;
}

interface CatchCase {
  tier: string;
  key: 'ArrowUp' | 'ArrowDown';
  direction: 'up' | 'down';
  handled: boolean;
  docNode: PmNode;
  select: (d: PmNode) => Selection;
}

const CASES: CatchCase[] = [
  {
    tier: 'L0',
    key: 'ArrowDown',
    direction: 'down',
    handled: true,
    docNode: doc(p('x'), jsx()),
    select: (d) => TextSelection.create(d, 2),
  },
  {
    tier: 'L2',
    key: 'ArrowUp',
    direction: 'up',
    handled: false,
    docNode: doc(jsx(jsx(p('a'))), jsx(p('b'), p('c'))),
    select: (d) => NodeSelection.create(d, 11),
  },
  {
    tier: 'L2',
    key: 'ArrowDown',
    direction: 'down',
    handled: false,
    docNode: doc(p('x'), p('y')),
    select: (d) => NodeSelection.create(d, 0),
  },
  {
    tier: 'L2c',
    key: 'ArrowUp',
    direction: 'up',
    handled: true,
    docNode: doc(p('x'), jsx(p('a'))),
    select: (d) => TextSelection.create(d, 5),
  },
  {
    tier: 'L2d',
    key: 'ArrowDown',
    direction: 'down',
    handled: true,
    docNode: doc(p('x'), jsx(p('a'))),
    select: (d) => TextSelection.create(d, 2),
  },
];

describe('KeyboardNav selection-dispatch failures (precedent #structural-keyboard-contract)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetParseHealth();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    resetParseHealth();
  });

  test.each(CASES)(
    '$tier $key: a RangeError is counted and reported with its tier instead of escaping',
    ({ tier, key, direction, handled, docNode, select }) => {
      const editor = editorThatFailsToDispatch(docNode, select, new RangeError('stale position'));

      expect(shortcuts[key]?.({ editor })).toBe(handled);

      expect(getParseHealth().jsxArrowNodeSelectFailed).toEqual({ [direction]: 1 });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
        event: 'jsx-component-arrow-node-select-failed',
        direction,
        tier,
        reason: 'stale position',
      });
    },
  );

  test.each(CASES)(
    '$tier $key: any other error propagates uncounted',
    ({ key, docNode, select }) => {
      const editor = editorThatFailsToDispatch(docNode, select, new TypeError('real bug'));

      expect(() => shortcuts[key]?.({ editor })).toThrow(TypeError);

      expect(getParseHealth().jsxArrowNodeSelectFailed).toEqual({});
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test('a RangeError reason is truncated to 500 characters', () => {
    const [l0] = CASES;
    if (l0 === undefined) throw new Error('no L0 case');
    const editor = editorThatFailsToDispatch(
      l0.docNode,
      l0.select,
      new RangeError('x'.repeat(900)),
    );

    shortcuts[l0.key]?.({ editor });

    expect(JSON.parse(String(warn.mock.calls[0]?.[0])).reason).toHaveLength(500);
  });
});

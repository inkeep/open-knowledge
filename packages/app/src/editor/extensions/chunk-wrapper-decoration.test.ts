import { Schema } from '@tiptap/pm/model';
import { EditorState, type Plugin, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type DecorationSource } from '@tiptap/pm/view';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  __resetFirstEmitForTesting,
  chunkWrapperDecorationKey,
  chunkWrapperDecorationPlugin,
  OK_CHUNK_WRAPPER_CLASS,
} from './chunk-wrapper-decoration';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 } } },
    blockquote: { group: 'block', content: 'block+' },
    list: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph block*' },
    jsxComponent: {
      group: 'block',
      content: 'block*',
      attrs: { componentName: { default: 'Callout' } },
    },
    text: { group: 'inline' },
  },
  marks: {},
});

interface DecorationSpec {
  from: number;
  to: number;
  attrs: Record<string, string>;
}

function decorationSpecs(state: EditorState): DecorationSpec[] | null {
  const plugin = state.plugins.find((p) => p.spec.key === chunkWrapperDecorationKey) as
    | Plugin
    | undefined;
  if (!plugin) return null;
  const decorationsFn = plugin.props.decorations;
  if (!decorationsFn) return null;
  const source = decorationsFn.call(plugin, state);
  if (!source) return null;
  const set = source as DecorationSet;
  const found = set.find() as unknown as Array<{
    from: number;
    to: number;
    type: { attrs?: Record<string, string | undefined> };
  }>;
  return found.map((d) => {
    const rawAttrs = d.type.attrs ?? {};
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (typeof v === 'string') attrs[k] = v;
    }
    return { from: d.from, to: d.to, attrs };
  });
}

function makeState(doc: ReturnType<typeof schema.node>): EditorState {
  return EditorState.create({
    doc,
    plugins: [chunkWrapperDecorationPlugin()],
  });
}

afterEach(() => {
  __resetFirstEmitForTesting();
});

test('appending a paragraph preserves block decorations without increasing reads of the first block bounds', () => {
  const paragraph = (text: string) => schema.node('paragraph', null, schema.text(text));
  function readsDuringAppend(prefixSize: number) {
    const blocks = Array.from({ length: prefixSize }, (_, i) => paragraph(`unrelated ${i}`));
    const doc = schema.node('doc', null, [...blocks, paragraph('end')]);
    const plugin = chunkWrapperDecorationPlugin();
    let reads = 0;
    const createNode = Decoration.node;
    const spy = vi.spyOn(Decoration, 'node').mockImplementation((from, to, attrs, spec) => {
      const decoration = createNode(from, to, attrs, spec);
      if (from === 0) {
        for (const bound of ['from', 'to'] as const) {
          const position = decoration[bound];
          Object.defineProperty(decoration, bound, {
            get() {
              reads++;
              return position;
            },
          });
        }
      }
      return decoration;
    });
    try {
      const state = EditorState.create({
        doc,
        plugins: [plugin],
        selection: TextSelection.atEnd(doc),
      });
      expect(decorationSpecs(state)).toHaveLength(prefixSize + 1);
      expect(reads).toBeGreaterThan(0);
      reads = 0;

      const appended = state.apply(state.tr.insert(doc.content.size, paragraph('new paragraph')));
      expect(plugin.props.decorations?.call(plugin, appended)).toBeTruthy();
      const constructionReads = reads;
      expect(appended.doc.lastChild?.textContent).toBe('new paragraph');
      const specs = decorationSpecs(appended);
      const expected = new Map<number, number>();
      appended.doc.forEach((node, from) => {
        expected.set(from, from + node.nodeSize);
      });
      expect(specs).toHaveLength(expected.size);
      for (const { from, to, attrs } of specs ?? []) {
        expect(to).toBe(expected.get(from));
        expected.delete(from);
        expect(attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
        expect(attrs['data-ok-selection-block']).toBe(
          from === state.selection.$from.before(1) ? '' : undefined,
        );
        expect(attrs['data-ok-fresh-block']).toBe(from === doc.content.size ? '' : undefined);
      }
      return constructionReads;
    } finally {
      spy.mockRestore();
    }
  }

  const short = readsDuringAppend(16);
  expect(readsDuringAppend(256)).toBeLessThanOrEqual(short);
});

describe('chunkWrapperDecorationPlugin — decoration emission', () => {
  test('empty doc (no block children) — returns null', () => {
    const doc = schema.node('doc', null, [schema.node('paragraph')]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(1);
    expect(specs?.[0].attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
  });

  test('single paragraph — one Decoration.node with ok-chunk-wrapper class', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('Hello world')]),
    ]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(1);
    expect(specs?.[0].attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
    expect(specs?.[0].from).toBe(0);
    expect(specs?.[0].to).toBe(doc.firstChild?.nodeSize);
  });

  test('mixed top-level blocks — heading included alongside paragraph + blockquote', () => {
    const para = schema.node('paragraph', null, [schema.text('first')]);
    const heading = schema.node('heading', { level: 2 }, [schema.text('second')]);
    const blockquote = schema.node('blockquote', null, [
      schema.node('paragraph', null, [schema.text('nested')]),
    ]);
    const doc = schema.node('doc', null, [para, heading, blockquote]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(3);
    for (const s of specs ?? []) {
      expect(s.attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
    }
    expect(specs?.[0].from).toBe(0);
    expect(specs?.[0].to).toBe(para.nodeSize);
    expect(specs?.[1].from).toBe(para.nodeSize);
    expect(specs?.[1].to).toBe(para.nodeSize + heading.nodeSize);
    expect(specs?.[2].from).toBe(para.nodeSize + heading.nodeSize);
    expect(specs?.[2].to).toBe(para.nodeSize + heading.nodeSize + blockquote.nodeSize);
  });

  test('many top-level blocks — N paragraphs produce N decorations', () => {
    const blocks = Array.from({ length: 20 }, (_, i) =>
      schema.node('paragraph', null, [schema.text(`block ${i}`)]),
    );
    const doc = schema.node('doc', null, blocks);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(20);
    for (const s of specs ?? []) {
      expect(s.attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
    }
  });

  test('jsxComponent top-level block — excluded (paint chrome lives outside the border box)', () => {
    const para1 = schema.node('paragraph', null, [schema.text('before')]);
    const callout = schema.node('jsxComponent', { componentName: 'Callout' }, [
      schema.node('paragraph', null, [schema.text('inside callout')]),
    ]);
    const para2 = schema.node('paragraph', null, [schema.text('after')]);
    const doc = schema.node('doc', null, [para1, callout, para2]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(2);
    expect(specs?.[0].from).toBe(0);
    expect(specs?.[0].to).toBe(para1.nodeSize);
    expect(specs?.[1].from).toBe(para1.nodeSize + callout.nodeSize);
    expect(specs?.[1].to).toBe(para1.nodeSize + callout.nodeSize + para2.nodeSize);
    for (const s of specs ?? []) {
      expect(s.attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
    }
  });

  test('doc of only jsxComponents — zero decorations emitted', () => {
    const callout1 = schema.node('jsxComponent', { componentName: 'Callout' }, [
      schema.node('paragraph', null, [schema.text('a')]),
    ]);
    const callout2 = schema.node('jsxComponent', { componentName: 'Callout' }, [
      schema.node('paragraph', null, [schema.text('b')]),
    ]);
    const doc = schema.node('doc', null, [callout1, callout2]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toBeNull();
  });

  test('list with multiple items — one decoration on the list, NOT per listItem (top-level only)', () => {
    const items = [
      schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('a')])]),
      schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('b')])]),
      schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('c')])]),
    ];
    const list = schema.node('list', null, items);
    const doc = schema.node('doc', null, [list]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(1);
    expect(specs?.[0].attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
    expect(specs?.[0].from).toBe(0);
    expect(specs?.[0].to).toBe(list.nodeSize);
  });
});

describe('chunkWrapperDecorationPlugin — plugin identity', () => {
  test('plugin uses chunkWrapperDecorationKey', () => {
    const plugin = chunkWrapperDecorationPlugin();
    expect(plugin.spec.key).toBe(chunkWrapperDecorationKey);
  });

  test('OK_CHUNK_WRAPPER_CLASS export matches the CSS contract', () => {
    expect(OK_CHUNK_WRAPPER_CLASS).toBe('ok-chunk-wrapper');
  });

  test('decoration spec is independent across plugin instances', () => {
    const p1 = chunkWrapperDecorationPlugin();
    const p2 = chunkWrapperDecorationPlugin();
    expect(p1).not.toBe(p2);
    expect(p1.spec.key).toBe(p2.spec.key);
  });
});

describe('chunkWrapperDecorationPlugin — graceful degradation', () => {
  test('plugin keeps emitting decorations in test env where CSS.supports is unavailable', () => {
    __resetFirstEmitForTesting();
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('hi')])]);
    const state = makeState(doc);
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(1);
    expect(specs?.[0].attrs.class).toBe(OK_CHUNK_WRAPPER_CLASS);
  });
});

describe('chunkWrapperDecorationPlugin — addProseMirrorPlugins idempotence', () => {
  test('repeat decoration call on same state returns equivalent decorations', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('one')]),
      schema.node('paragraph', null, [schema.text('two')]),
    ]);
    const state = makeState(doc);
    const first = decorationSpecs(state);
    const second = decorationSpecs(state);
    expect(first).toEqual(second);
  });
});

describe('chunkWrapperDecorationPlugin — ok/render/cv-auto-skip mark emission', () => {
  test('first non-empty emit fires ok/render/cv-auto-skip mark', () => {
    performance.clearMeasures('ok/render/cv-auto-skip');
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('hello')])]);
    const state = makeState(doc);
    decorationSpecs(state);
    const entries = performance.getEntriesByName('ok/render/cv-auto-skip');
    expect(entries.length).toBe(1);
  });

  test('subsequent emits within same session do not re-fire the mark', () => {
    performance.clearMeasures('ok/render/cv-auto-skip');
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('hello')])]);
    const state = makeState(doc);
    decorationSpecs(state);
    decorationSpecs(state);
    decorationSpecs(state);
    const entries = performance.getEntriesByName('ok/render/cv-auto-skip');
    expect(entries.length).toBe(1);
  });

  test('__resetFirstEmitForTesting allows re-observation of the mark', () => {
    performance.clearMeasures('ok/render/cv-auto-skip');
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('hello')])]);
    decorationSpecs(makeState(doc));
    expect(performance.getEntriesByName('ok/render/cv-auto-skip').length).toBe(1);

    __resetFirstEmitForTesting();
    decorationSpecs(makeState(doc));
    expect(performance.getEntriesByName('ok/render/cv-auto-skip').length).toBe(2);
  });
});

describe('chunkWrapperDecorationPlugin — fresh block visibility pin (PRD-13211)', () => {
  test('newly inserted non-selected blocks receive data-ok-fresh-block until released', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('first')]),
      schema.node('paragraph', null, [schema.text('second')]),
    ]);
    let state = makeState(doc);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1)));

    const insertPos = state.doc.child(0).nodeSize;
    state = state.apply(
      state.tr.insert(insertPos, schema.node('paragraph', null, [schema.text('inserted')])),
    );

    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(3);
    expect(specs?.[0]?.attrs['data-ok-selection-block']).toBe('');
    expect(specs?.[1]?.attrs['data-ok-fresh-block']).toBe('');
    expect(specs?.[2]?.attrs['data-ok-fresh-block']).toBeUndefined();

    state = state.apply(state.tr.setMeta(chunkWrapperDecorationKey, { releaseFresh: true }));
    const released = decorationSpecs(state);
    expect(released?.[1]?.attrs['data-ok-fresh-block']).toBeUndefined();
  });

  test('in-place text edits inside an existing block do not mark it fresh', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('first')]),
      schema.node('paragraph', null, [schema.text('second')]),
    ]);
    let state = makeState(doc);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1)));

    const secondStart = state.doc.child(0).nodeSize + 1;
    state = state.apply(state.tr.insertText(' updated', secondStart + 'second'.length));

    const specs = decorationSpecs(state);
    expect(specs?.[1]?.attrs['data-ok-fresh-block']).toBeUndefined();
  });

  test('node-type replacement marks the replaced block fresh', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('first')]),
      schema.node('paragraph', null, [schema.text('second')]),
    ]);
    let state = makeState(doc);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1)));

    const secondFrom = state.doc.child(0).nodeSize;
    const secondTo = secondFrom + state.doc.child(1).nodeSize;
    state = state.apply(
      state.tr.replaceWith(
        secondFrom,
        secondTo,
        schema.node('heading', { level: 2 }, [schema.text('second')]),
      ),
    );

    const specs = decorationSpecs(state);
    expect(specs?.[1]?.attrs['data-ok-fresh-block']).toBe('');
  });

  test('bulk hydration over the live-edit cap leaves blocks on content-visibility: auto', () => {
    const state = makeState(schema.node('doc', null, [schema.node('paragraph')]));
    const bulk = Array.from({ length: 30 }, (_, i) =>
      schema.node('paragraph', null, [schema.text(`block ${i}`)]),
    );
    const hydrated = state.apply(state.tr.replaceWith(0, state.doc.content.size, bulk));
    const specs = decorationSpecs(hydrated);
    expect(specs).toHaveLength(30);
    expect(specs?.filter((s) => s.attrs['data-ok-fresh-block'] === '')).toEqual([]);
  });

  test('accumulated fresh blocks stay bounded across transactions when no frame releases them', () => {
    let state = makeState(
      schema.node('doc', null, [schema.node('paragraph', null, [schema.text('anchor')])]),
    );
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1)));
    for (let i = 0; i < 30; i++) {
      const end = state.doc.content.size;
      state = state.apply(
        state.tr.insert(end, schema.node('paragraph', null, [schema.text(`added ${i}`)])),
      );
    }
    const specs = decorationSpecs(state);
    expect(specs).toHaveLength(31);
    const freshCount = specs?.filter((s) => s.attrs['data-ok-fresh-block'] === '').length ?? 0;
    expect(freshCount).toBe(20);
  });
});

test('drawing replacement paragraphs avoids repeated reads of the first block decoration', () => {
  function readsDuringDraw(count: number) {
    const paragraph = (text: string) => schema.node('paragraph', null, schema.text(text));
    const plugin = chunkWrapperDecorationPlugin();
    const state = EditorState.create({
      doc: schema.node('doc', null, [paragraph('initial')]),
      plugins: [plugin],
    });
    let reads = 0;
    const createNode = Decoration.node;
    const spy = vi.spyOn(Decoration, 'node').mockImplementation((from, to, attrs, spec) => {
      const decoration = createNode(from, to, attrs, spec);
      if (from === 0) {
        for (const key of ['type', 'from', 'to'] as const) {
          const value: unknown = Reflect.get(decoration, key);
          Object.defineProperty(decoration, key, {
            get() {
              reads++;
              return value;
            },
          });
        }
      }
      return decoration;
    });
    try {
      const blocks = Array.from({ length: count }, (_, index) => paragraph('block ' + index));
      const next = state.apply(state.tr.replaceWith(0, state.doc.content.size, blocks));
      const source = plugin.props.decorations?.call(plugin, next);
      expect(source).toBeInstanceOf(DecorationSet);
      if (!source) throw new Error('Missing paragraph decorations');
      expect(decorationSpecs(next)).toHaveLength(count);
      expect(reads).toBeGreaterThan(0);
      reads = 0;
      const inherited: Decoration[] = [];
      next.doc.forEach((child, offset) => {
        source.forChild(offset, child).forEachSet((set) => inherited.push(...set.find()));
      });
      expect(inherited).toEqual([]);
      return reads;
    } finally {
      spy.mockRestore();
    }
  }

  const short = readsDuringDraw(16);
  expect(readsDuringDraw(256)).toBeLessThanOrEqual(short);
});

test('mapped block decorations keep nested nodes and clip crossing inline marks', () => {
  const paragraph = (text: string) => schema.node('paragraph', null, schema.text(text));
  const quote = schema.node('blockquote', null, paragraph('abc'));
  const doc = schema.node('doc', null, [quote, paragraph('tail')]);
  const attrs = { class: 'mark' };
  const ranges = (source: DecorationSource) => {
    const result: Array<[number, number, string]> = [];
    source.forEachSet((set) => {
      for (const span of set.find()) result.push([span.from, span.to, span.spec.id]);
    });
    return result.sort((a, b) => a[0] - b[0]);
  };
  const outer = Decoration.node(0, 7, attrs, { id: 'quote' });
  const tail = Decoration.node(7, 13, attrs, { id: 'tail' });
  const flat = DecorationSet.create(doc, [outer, tail]);
  expect(flat.find(7, 7).map((span) => span.spec.id)).toEqual(['quote', 'tail']);
  const nested = Decoration.node(1, 6, attrs, { id: 'paragraph' });
  const invalid = Decoration.node(0, 6, attrs, { id: 'partial quote' });
  const layered = DecorationSet.create(doc, [tail, nested, outer, invalid]);
  expect(ranges(layered.forChild(0, quote))).toEqual([[0, 5, 'paragraph']]);
  expect(ranges(layered)).toEqual([
    [0, 7, 'quote'],
    [1, 6, 'paragraph'],
    [7, 13, 'tail'],
  ]);

  const edit = EditorState.create({ doc }).tr.insertText('X', 3);
  const mapped = layered.map(edit.mapping, edit.doc);
  const crossing = Decoration.inline(3, 10, attrs, { id: 'crossing' });
  const combined = mapped.add(edit.doc, [crossing]);
  expect(ranges(combined.forChild(0, edit.doc.child(0)))).toEqual([
    [0, 6, 'paragraph'],
    [2, 6, 'crossing'],
  ]);
  expect(ranges(combined.forChild(8, edit.doc.child(1)))).toEqual([[0, 1, 'crossing']]);
  expect(ranges(combined.remove([crossing]))).toEqual([
    [0, 8, 'quote'],
    [1, 7, 'paragraph'],
    [8, 14, 'tail'],
  ]);
});

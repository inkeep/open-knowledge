import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { describe, expect, test, vi } from 'vitest';
import { brokenRefField, scanBrokenRefs } from './broken-ref-field';

function createState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown({ base: markdownLanguage, extensions: [GFM] })],
  });
}

function collectRanges(state: EditorState): Array<{ from: number; to: number }> {
  const decos = scanBrokenRefs(state);
  const ranges: Array<{ from: number; to: number }> = [];
  const cursor = decos.iter();
  while (cursor.value) {
    ranges.push({ from: cursor.from, to: cursor.to });
    cursor.next();
  }
  return ranges;
}

function observePrefixReads(doc: Text, seen: Set<string>): void {
  if (doc.children) {
    for (const child of doc.children) observePrefixReads(child, seen);
    return;
  }
  if (!('text' in doc) || !Array.isArray(doc.text))
    throw new Error('Expected CodeMirror text leaf');
  for (const [index, line] of doc.text.entries()) {
    if (typeof line === 'string' && line.startsWith('u')) {
      Object.defineProperty(doc.text, index, {
        get() {
          seen.add(line);
          return line;
        },
      });
    }
  }
}

function brokenMarks(state: EditorState) {
  const marks: Array<[number, number]> = [];
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === 'function') continue;
    for (const cursor = set.iter(); cursor.value; cursor.next()) {
      if (cursor.value.spec.class === 'cm-link-ref-broken') marks.push([cursor.from, cursor.to]);
    }
  }
  return marks;
}

test('appending a paragraph preserves reference marks without rereading a growing prefix', () => {
  function readsDuringAppend(prefixSize: number, mode: 'parser only' | 'with field') {
    const reference = '[keep][missing]';
    const prefix = Array.from({ length: prefixSize }, (_, i) => `u${i}`);
    const paragraphs = [
      ...Array<string>(40).fill('head'),
      ...prefix,
      ...Array<string>(40).fill('tail'),
    ];
    const doc = Text.of([reference, '', ...paragraphs.flatMap((line) => [line, '']), '', 'end']);
    const seen = new Set<string>();
    observePrefixReads(doc, seen);
    const extensions = mode === 'parser only' ? [markdown()] : [markdown(), brokenRefField];
    const state = EditorState.create({ doc, extensions });
    const expectedMark = mode === 'parser only' ? [] : [[0, reference.length]];
    expect(brokenMarks(state)).toEqual(expectedMark);
    expect(doc.toJSON()).toContain(reference);
    expect(seen.size).toBe(prefixSize);

    seen.clear();
    const appended = state.update({
      changes: { from: doc.length, insert: '\n\nnew paragraph' },
    }).state;
    expect(brokenMarks(appended)).toEqual(expectedMark);
    const reads = seen.size;

    const defined = appended.update({
      changes: { from: appended.doc.length, insert: '\n\n[missing]: https://example.invalid/link' },
    }).state;
    expect(brokenMarks(defined)).toEqual([]);
    return reads;
  }

  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const parserShort = readsDuringAppend(16, 'parser only');
    const parserLong = readsDuringAppend(256, 'parser only');
    expect(parserLong).toBeLessThanOrEqual(parserShort);

    const short = readsDuringAppend(16, 'with field');
    const long = readsDuringAppend(256, 'with field');
    expect(
      long,
      `Parser alone read ${parserShort} and ${parserLong} prefix lines`,
    ).toBeLessThanOrEqual(short);
  } finally {
    vi.useRealTimers();
  }
});

describe('broken-ref-field', () => {
  test('broken reference gets marked', () => {
    const state = createState('[click here][missing]\n\nSome text.');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].from).toBe(0);
    expect(ranges[0].to).toBe(21);
  });

  test('valid reference does not get marked', () => {
    const state = createState('[click here][intro]\n\n[intro]: https://example.com');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('case-insensitive label matching', () => {
    const state = createState('[text][MyLabel]\n\n[mylabel]: https://example.com');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('removing a definition marks all its references', () => {
    const withDef = createState('[a][foo] and [b][foo]\n\n[foo]: https://example.com');
    expect(collectRanges(withDef)).toHaveLength(0);

    const withoutDef = createState('[a][foo] and [b][foo]');
    const ranges = collectRanges(withoutDef);
    expect(ranges).toHaveLength(2);
  });

  test('adding a definition clears all its broken marks', () => {
    const broken = createState('[text][new]');
    expect(collectRanges(broken)).toHaveLength(1);

    const fixed = createState('[text][new]\n\n[new]: https://example.com');
    expect(collectRanges(fixed)).toHaveLength(0);
  });

  test('multiple definitions and references', () => {
    const doc = [
      '[a][one] [b][two] [c][three]',
      '',
      '[one]: https://one.com',
      '[two]: https://two.com',
    ].join('\n');
    const state = createState(doc);
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(1);
    const text = doc.slice(ranges[0].from, ranges[0].to);
    expect(text).toBe('[c][three]');
  });

  test('definition lines are not matched as inline references', () => {
    const state = createState('[label]: https://example.com');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('empty doc produces no decorations', () => {
    const state = createState('');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('doc with no references produces no decorations', () => {
    const state = createState('# Hello\n\nJust a paragraph with [inline](url) links.');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('references inside fenced code blocks are NOT marked', () => {
    const doc = [
      '# Fenced code example',
      '',
      '```markdown',
      '[foo][missing] is a broken ref',
      '',
      '[real]: https://example.com',
      '```',
      '',
      'After the fence: no refs here.',
    ].join('\n');
    const state = createState(doc);
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('references inside inline code (backticks) are NOT marked', () => {
    const state = createState('Use `[label][missing]` syntax for refs.');
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(0);
  });

  test('broken refs OUTSIDE a fence are still marked when fence-internal refs exist', () => {
    const doc = ['```markdown', '[fenced][noexist]', '```', '', '[real-broken][also-missing]'].join(
      '\n',
    );
    const state = createState(doc);
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(1);
    const text = doc.slice(ranges[0].from, ranges[0].to);
    expect(text).toBe('[real-broken][also-missing]');
  });

  test('definition INSIDE a fence does NOT resolve a real reference outside', () => {
    const doc = ['```markdown', '[foo]: https://example.com', '```', '', '[link][foo]'].join('\n');
    const state = createState(doc);
    const ranges = collectRanges(state);
    expect(ranges).toHaveLength(1);
    const text = doc.slice(ranges[0].from, ranges[0].to);
    expect(text).toBe('[link][foo]');
  });
});

test('editing code fences updates distant reference marks in the same transaction', () => {
  const outside = '[outside][target]';
  const inside = '[inside][missing]';
  const doc = [
    outside,
    '',
    '~~~md',
    '[TARGET]: /page',
    inside,
    '~~~',
    '',
    '`[code][missing]`',
  ].join('\n');
  const state = EditorState.create({ doc, extensions: [markdown(), brokenRefField] });
  expect(brokenMarks(state)).toEqual([[0, outside.length]]);

  const opening = doc.indexOf('~~~md');
  const closing = doc.lastIndexOf('~~~');
  const unfence = state.update({
    changes: [
      { from: opening, to: opening + '~~~md'.length },
      { from: closing, to: closing + '~~~'.length },
    ],
  });
  const insideStart = doc.indexOf(inside) - '~~~md'.length;
  expect(brokenMarks(unfence.state)).toEqual([[insideStart, insideStart + inside.length]]);

  const restored = unfence.state.update({ changes: unfence.changes.invert(state.doc) }).state;
  expect(brokenMarks(restored)).toEqual([[0, outside.length]]);
});

test('one transaction that joins, splits and renames lines updates every changed range', () => {
  const doc = ['intro', '[a][target]', '', 'middle [b][target]', '', '[target]: /page'].join('\n');
  const state = EditorState.create({ doc, extensions: [markdown(), brokenRefField] });
  expect(brokenMarks(state)).toEqual([]);

  const join = doc.indexOf('\n[a]');
  const split = doc.indexOf(' [b]');
  const label = doc.lastIndexOf('target');
  const edit = state.update({
    changes: [
      { from: join, to: join + 1, insert: ' ' },
      { from: split, to: split + 1, insert: '\n' },
      { from: label, to: label + 'target'.length, insert: 'other' },
    ],
  });
  const text = edit.state.doc.toString();
  const marked = ['[a][target]', '[b][target]'].map((ref) => [
    text.indexOf(ref),
    text.indexOf(ref) + ref.length,
  ]);
  expect(brokenMarks(edit.state)).toEqual(marked);

  const restored = edit.state.update({ changes: edit.changes.invert(state.doc) }).state;
  expect(brokenMarks(restored)).toEqual([]);
});

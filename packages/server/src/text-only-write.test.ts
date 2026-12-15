import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  replacedOnce,
  TEXT_BYTES_FIXTURES,
  type TextBytesFixture,
} from '../../core/src/text-bytes-oracle.test-helper.ts';
import { stageTextOnlyContent, writeTextOnlyContent } from './text-only-write.ts';

function replicaPair(text: string): readonly [Y.Doc, Y.Doc] {
  const writer = new Y.Doc();
  writer.getText('source').insert(0, text);
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(writer));
  return [writer, remote];
}

function deliver(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
}

const CHANGES: Record<(typeof TEXT_BYTES_FIXTURES)[number]['name'], readonly [string, string]> = {
  CRLF: ['b = 2', 'b = 20'],
  BOM: ['first', 'FIRST'],
  'BOM plus CRLF': ['alpha', 'ALPHA'],
  tabs: ['strip app', 'strip -s app'],
  'no final newline': ['three', 'THREE'],
  'mixed endings': ['crlf two', 'crlf 2'],
  emoji: ['😀', '😁'],
};

test('removing and restoring a BOM preserves a relative position in unchanged text', () => {
  const document = new Y.Doc();
  const source = document.getText('source');
  writeTextOnlyContent(document, '\uFEFFalpha\nbeta\n');
  const position = Y.createRelativePositionFromTypeIndex(source, 3);

  writeTextOnlyContent(document, 'alpha\nbeta\n');
  expect(Y.createAbsolutePositionFromRelativePosition(position, document)?.index).toBe(2);

  writeTextOnlyContent(document, '\uFEFFalpha\nbeta\n');
  expect(source.toString()).toBe('\uFEFFalpha\nbeta\n');
  expect(Y.createAbsolutePositionFromRelativePosition(position, document)?.index).toBe(3);
});

describe.each(TEXT_BYTES_FIXTURES)('a $name text document', (fixture: TextBytesFixture) => {
  const [search, replacement] = CHANGES[fixture.name as keyof typeof CHANGES];
  const edited = replacedOnce(fixture.text, search, replacement);

  test('a text-only write stores exactly the new bytes on the writer and on a remote replica', () => {
    const [writer, remote] = replicaPair(fixture.text);
    writer.transact(() => writeTextOnlyContent(writer, edited));
    deliver(writer, remote);
    expect(writer.getText('source').toString()).toBe(edited);
    expect(remote.getText('source').toString()).toBe(edited);
  });

  test('a text-only write and a concurrent peer insert at the start of the last line both land byte for byte', () => {
    const [writer, remote] = replicaPair(fixture.text);
    const peerText = remote.getText('source');
    const lastLineStart = fixture.text.lastIndexOf('\n', fixture.text.length - 2) + 1;
    const peerEdited = `${fixture.text.slice(0, lastLineStart)}>${fixture.text.slice(lastLineStart)}`;
    const both = replacedOnce(peerEdited, search, replacement);
    writer.transact(() => writeTextOnlyContent(writer, edited));
    peerText.insert(lastLineStart, '>');
    deliver(writer, remote);
    deliver(remote, writer);
    expect(writer.getText('source').toString()).toBe(both);
    expect(peerText.toString()).toBe(both);
  });
});

test('a text-only write clears a stale Markdown fragment and staging keeps the source exact', () => {
  const document = new Y.Doc();
  const fragment = document.getXmlFragment('default');
  fragment.insert(0, [new Y.XmlElement('paragraph')]);
  document.getText('source').insert(0, 'all: app\n');
  document.transact(() => writeTextOnlyContent(document, 'all: app\n\tcc app.c\n'));
  expect(fragment.length).toBe(0);
  expect(document.getText('source').toString()).toBe('all: app\n\tcc app.c\n');

  const staged = new Y.Doc();
  Y.applyUpdate(staged, stageTextOnlyContent(Y.encodeStateAsUpdate(document), '\uFEFFx\r\n'));
  expect(staged.getText('source').toString()).toBe('\uFEFFx\r\n');
  expect(staged.getXmlFragment('default').length).toBe(0);
});

const BOARD_ELEMENTS = [
  { id: 'a', type: 'rectangle', x: 0, strokeColor: '#1e1e1e', version: 4, versionNonce: 10 },
  { id: 'b', type: 'ellipse', x: 100, strokeColor: '#1e1e1e', version: 7, versionNonce: 20 },
  { id: 'c', type: 'diamond', x: 200, strokeColor: '#1e1e1e', version: 2, versionNonce: 30 },
];

function boardText(
  elements: readonly Record<string, unknown>[],
  viewBackgroundColor = '#ffffff',
): string {
  return JSON.stringify(
    { type: 'excalidraw', version: 2, elements, appState: { viewBackgroundColor }, files: {} },
    null,
    2,
  );
}

function recolored(id: string): Record<string, unknown>[] {
  return BOARD_ELEMENTS.map((element) =>
    element.id === id ? { ...element, strokeColor: '#e03131' } : element,
  );
}

function elementText(text: string, id: string): string {
  const start = text.lastIndexOf('{', text.indexOf(`"id": "${id}"`));
  return text.slice(start, text.indexOf('}', start) + 1);
}

function writtenSpan(before: string, after: string): { removed: string; inserted: string } {
  const document = new Y.Doc();
  const source = document.getText('source');
  source.insert(0, before);
  let removed = '';
  let inserted = '';
  source.observe((event) => {
    let index = 0;
    for (const change of event.delta) {
      if (change.retain !== undefined) index += change.retain;
      if (change.delete !== undefined) {
        removed += before.slice(index, index + change.delete);
        index += change.delete;
      }
      if (typeof change.insert === 'string') inserted += change.insert;
    }
  });
  document.transact(() => writeTextOnlyContent(document, after));
  expect(source.toString()).toBe(after);
  return { removed, inserted };
}

describe('a text-only write to an Excalidraw board', () => {
  test.each([
    ['one element recolored', boardText(recolored('b'))],
    ['an element added', boardText([...BOARD_ELEMENTS, { id: 'd', type: 'line', x: 1 }])],
    ['an element removed', boardText(BOARD_ELEMENTS.filter(({ id }) => id !== 'b'))],
    ['the canvas background changed', boardText(BOARD_ELEMENTS, '#000000')],
    ['an element and the canvas background changed', boardText(recolored('a'), '#000000')],
    ['a byte order mark added', `﻿${boardText(recolored('c'))}`],
  ])('stores exactly the new bytes when %s', (_label, after) => {
    writtenSpan(boardText(BOARD_ELEMENTS), after);
  });

  test('replaces the whole text of the one element that changed', () => {
    const before = boardText(BOARD_ELEMENTS);
    const after = boardText(recolored('b'));

    expect(writtenSpan(before, after)).toEqual({
      removed: elementText(before, 'b'),
      inserted: elementText(after, 'b'),
    });
  });

  test('replaces each changed element on its own and leaves an unchanged one between them', () => {
    const before = boardText(BOARD_ELEMENTS);
    const after = boardText(
      BOARD_ELEMENTS.map((element) =>
        element.id === 'b' ? element : { ...element, strokeColor: '#e03131' },
      ),
    );

    const { removed, inserted } = writtenSpan(before, after);
    expect(removed).toBe(`${elementText(before, 'a')}${elementText(before, 'c')}`);
    expect(inserted).toBe(`${elementText(after, 'a')}${elementText(after, 'c')}`);
  });

  test('removes a deleted element whole, with one separator', () => {
    const before = boardText(BOARD_ELEMENTS);
    const { removed, inserted } = writtenSpan(
      before,
      boardText(BOARD_ELEMENTS.filter(({ id }) => id !== 'b')),
    );

    expect(inserted).toBe('');
    expect(removed.replace(elementText(before, 'b'), '')).toMatch(/^[\s]*,[\s]*$/);
  });

  test.each([
    ['moved to the front', [BOARD_ELEMENTS[2], BOARD_ELEMENTS[0], BOARD_ELEMENTS[1]], ['a', 'b']],
    [
      'added while another element is recolored',
      [...recolored('a'), { id: 'd', type: 'line', x: 1 }],
      ['b', 'c'],
    ],
  ])(
    'leaves elements whose text did not change untouched when one is %s',
    (_label, elements, untouched) => {
      const before = boardText(BOARD_ELEMENTS);
      const { removed } = writtenSpan(before, boardText(elements));

      for (const id of untouched) expect(removed).not.toContain(elementText(before, id));
    },
  );

  test('replaces the whole changed element of a board written without a type', () => {
    const typeless = (elements: readonly Record<string, unknown>[]) =>
      JSON.stringify({ elements, appState: {} }, null, 2);
    const before = typeless(BOARD_ELEMENTS);
    const after = typeless(recolored('b'));

    expect(writtenSpan(before, after)).toEqual({
      removed: elementText(before, 'b'),
      inserted: elementText(after, 'b'),
    });
  });

  test('replaces the whole canvas setting that changed', () => {
    const before = boardText(BOARD_ELEMENTS);

    expect(writtenSpan(before, boardText(BOARD_ELEMENTS, '#000000'))).toEqual({
      removed: '"viewBackgroundColor": "#ffffff"',
      inserted: '"viewBackgroundColor": "#000000"',
    });
  });

  test('adds an image entry whole, and leaves the elements untouched', () => {
    const withFiles = (files: Record<string, unknown>) =>
      JSON.stringify(
        { type: 'excalidraw', version: 2, elements: BOARD_ELEMENTS, appState: {}, files },
        null,
        2,
      );
    const image = { id: 'img', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA' };
    const { removed, inserted } = writtenSpan(withFiles({}), withFiles({ img: image }));

    expect(removed.trim()).toBe('');
    expect(inserted).toContain(JSON.stringify(image, null, 2).replaceAll('\n', '\n    '));
    expect(inserted).not.toContain('"elements"');
  });

  test('replaces only the changed element and the changed setting when one write changes both', () => {
    const before = boardText(BOARD_ELEMENTS);
    const { removed, inserted } = writtenSpan(before, boardText(recolored('b'), '#000000'));

    expect(removed).toBe(`${elementText(before, 'b')}"viewBackgroundColor": "#ffffff"`);
    expect(inserted).toBe(
      `${elementText(boardText(recolored('b')), 'b')}"viewBackgroundColor": "#000000"`,
    );
  });

  test('replaces only the image entry that changed', () => {
    const image = (id: string, data: string) => ({ id, mimeType: 'image/png', dataURL: data });
    const withFiles = (files: Record<string, unknown>) =>
      JSON.stringify({ type: 'excalidraw', elements: BOARD_ELEMENTS, files }, null, 2);
    const before = withFiles({ one: image('one', 'data:a'), two: image('two', 'data:b') });
    const after = withFiles({ one: image('one', 'data:a'), two: image('two', 'data:c') });
    const entry = (text: string) => {
      const start = text.indexOf('"two": {');
      return text.slice(start, text.indexOf('}', start) + 1);
    };

    expect(writtenSpan(before, after)).toEqual({ removed: entry(before), inserted: entry(after) });
  });

  test('still replaces only the changed element when the write moves a top-level key', () => {
    const before = boardText(BOARD_ELEMENTS);
    const moved = JSON.stringify(
      {
        type: 'excalidraw',
        version: 2,
        appState: { viewBackgroundColor: '#ffffff' },
        elements: recolored('b'),
        files: {},
      },
      null,
      2,
    );
    const { removed } = writtenSpan(before, moved);

    expect(removed).not.toContain(elementText(before, 'a'));
    expect(removed).not.toContain(elementText(before, 'c'));
  });

  test('keeps the smallest change for JSON that is not an Excalidraw board', () => {
    const before = JSON.stringify({ type: 'other', elements: BOARD_ELEMENTS }, null, 2);
    const after = JSON.stringify({ type: 'other', elements: recolored('b') }, null, 2);

    expect(writtenSpan(before, after)).toEqual({ removed: '1e1e1e', inserted: 'e03131' });
  });
});

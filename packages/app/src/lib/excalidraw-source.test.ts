import { isDeepStrictEqual } from 'node:util';
import { writeTextOnlyContent } from '@inkeep/openknowledge-server/text-only-write';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  applyExcalidrawSourcePlan,
  parseExcalidrawSource,
  planExcalidrawSourceUpdate,
} from './excalidraw-source.ts';

interface BoardElement {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly strokeColor: string;
  readonly groupIds: readonly string[];
  readonly index: string;
  readonly seed: number;
  readonly version: number;
  readonly versionNonce: number;
  readonly updated: number;
}

interface BoardFile {
  readonly id: string;
  readonly mimeType: string;
  readonly dataURL: string;
  readonly created: number;
}

interface Board {
  readonly type: 'excalidraw';
  readonly version: number;
  readonly source: string;
  readonly elements: readonly BoardElement[];
  readonly appState: { readonly viewBackgroundColor: string; readonly gridSize: number };
  readonly files: Readonly<Record<string, BoardFile>>;
}

type BoardEdit = (board: Board) => Board;

const COLORS = ['#1e1e1e', '#e03131', '#2f9e44', '#1971c2', '#f08c00'];

function shape(id: string, position: number): BoardElement {
  return {
    id,
    type: 'rectangle',
    x: 100 * position,
    y: 40,
    width: 120,
    height: 80,
    strokeColor: '#1e1e1e',
    groupIds: [],
    index: `a${position}`,
    seed: 100 + position,
    version: 44,
    versionNonce: 1000 + position,
    updated: 1_700_000_000_000 + position,
  };
}

function changed(
  element: BoardElement,
  changes: Partial<BoardElement>,
  versionNonce: number,
): BoardElement {
  return {
    ...element,
    ...changes,
    version: element.version + 1,
    versionNonce,
    updated: element.updated + 1,
  };
}

function boardText(elements: readonly BoardElement[]): string {
  const board: Board = {
    type: 'excalidraw',
    version: 2,
    source: 'https://excalidraw.com',
    elements,
    appState: { viewBackgroundColor: '#ffffff', gridSize: 20 },
    files: {},
  };
  return JSON.stringify(board, null, 2);
}

function imageFile(id: string): BoardFile {
  return { id, mimeType: 'image/png', dataURL: `data:image/png;base64,${id}`, created: 1 };
}

function background(color: string): BoardEdit {
  return (board) => ({ ...board, appState: { ...board.appState, viewBackgroundColor: color } });
}

function withImage(file: BoardFile): BoardEdit {
  return (board) => ({ ...board, files: { ...board.files, [file.id]: file } });
}

function onElements(
  edit: (elements: readonly BoardElement[]) => readonly BoardElement[],
): BoardEdit {
  return (board) => ({ ...board, elements: edit(board.elements) });
}

function readable(text: string): Board {
  const reading = parseExcalidrawSource(text);
  if (reading === undefined) throw new Error(`the board text cannot be read:\n${text}`);
  return reading.value as Board;
}

function peers(text: string, clientIds: readonly number[]): Y.Doc[] {
  const docs = clientIds.map((clientId) => {
    const doc = new Y.Doc();
    doc.clientID = clientId;
    return doc;
  });
  docs[0].getText('source').insert(0, text);
  const seed = Y.encodeStateAsUpdate(docs[0]);
  for (const doc of docs.slice(1)) Y.applyUpdate(doc, seed);
  return docs;
}

function sync(docs: readonly Y.Doc[]): void {
  const updates = docs.map((doc) => Y.encodeStateAsUpdate(doc));
  for (const doc of docs) for (const update of updates) Y.applyUpdate(doc, update);
}

function textOf(doc: Y.Doc): string {
  return doc.getText('source').toString();
}

function write(
  doc: Y.Doc,
  edit: (elements: readonly BoardElement[]) => readonly BoardElement[],
): void {
  writeBoard(doc, onElements(edit));
}

function writeBoard(doc: Y.Doc, edit: BoardEdit): void {
  const text = doc.getText('source');
  if (parseExcalidrawSource(text.toString())?.repair !== null) {
    throw new Error(`an editor wrote to text it had not repaired:\n${text.toString()}`);
  }
  const before = readable(text.toString());
  const plan = planExcalidrawSourceUpdate(
    text.toString(),
    JSON.stringify(before),
    JSON.stringify(edit(before)),
  );
  if (plan === undefined) throw new Error('the planner refused a write to a readable board');
  if (!applyExcalidrawSourcePlan(text, plan)) throw new Error('the planned write did not apply');
}

function agentWrites(
  doc: Y.Doc,
  edit: (elements: readonly BoardElement[]) => readonly BoardElement[],
): void {
  agentWritesBoard(doc, onElements(edit));
}

function agentWritesBoard(doc: Y.Doc, edit: BoardEdit): void {
  const text = textOf(doc);
  const before = readable(text);
  const plan = planExcalidrawSourceUpdate(
    text,
    JSON.stringify(before),
    JSON.stringify(edit(before)),
  );
  if (plan === undefined) throw new Error('an agent could not produce its new board text');
  doc.transact(() => writeTextOnlyContent(doc, plan.after));
}

function repairAsAnEditorDoes(doc: Y.Doc): void {
  const repair = parseExcalidrawSource(textOf(doc))?.repair;
  if (repair !== undefined && repair !== null)
    applyExcalidrawSourcePlan(doc.getText('source'), repair);
}

function deliver(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
}

function settles(docs: readonly Y.Doc[], maxRounds: number, editors = docs): number {
  for (let round = 0; round <= maxRounds; round += 1) {
    const texts = docs.map(textOf);
    const settled =
      texts.every((text) => text === texts[0]) && parseExcalidrawSource(texts[0])?.repair === null;
    if (settled) return round;
    for (const doc of editors) repairAsAnEditorDoes(doc);
    sync(docs);
  }
  throw new Error(`the board did not settle within ${maxRounds} repair rounds`);
}

function strictElements(text: string): BoardElement[] {
  return (JSON.parse(text) as Board).elements.slice();
}

const X = shape('x', 0);
const Y_SHAPE = shape('y', 1);

describe('two people changing the same board element at the same moment', () => {
  test.each<
    [
      string,
      (elements: readonly BoardElement[]) => readonly BoardElement[],
      (elements: readonly BoardElement[]) => readonly BoardElement[],
      readonly BoardElement[],
    ]
  >([
    [
      'both drag it, to x = 50 and x = 70',
      (elements) => elements.map((e) => (e.id === 'x' ? changed(e, { x: 50 }, 7001) : e)),
      (elements) => elements.map((e) => (e.id === 'x' ? changed(e, { x: 70 }, 7002) : e)),
      [changed(X, { x: 50 }, 7001), Y_SHAPE],
    ],
    [
      'both recolor it',
      (elements) =>
        elements.map((e) => (e.id === 'x' ? changed(e, { strokeColor: '#e03131' }, 7002) : e)),
      (elements) =>
        elements.map((e) => (e.id === 'x' ? changed(e, { strokeColor: '#2f9e44' }, 7001) : e)),
      [changed(X, { strokeColor: '#2f9e44' }, 7001), Y_SHAPE],
    ],
    [
      'one deletes it while the other recolors it',
      (elements) => elements.filter((e) => e.id !== 'x'),
      (elements) =>
        elements.map((e) => (e.id === 'x' ? changed(e, { strokeColor: '#2f9e44' }, 7001) : e)),
      [changed(X, { strokeColor: '#2f9e44' }, 7001), Y_SHAPE],
    ],
    [
      'one groups it with another element while the other drags it',
      (elements) => elements.map((e) => changed(e, { groupIds: ['group'] }, 7001)),
      (elements) => elements.map((e) => (e.id === 'x' ? changed(e, { x: 70 }, 7002) : e)),
      [changed(X, { groupIds: ['group'] }, 7001), changed(Y_SHAPE, { groupIds: ['group'] }, 7001)],
    ],
    [
      'one recolors it while the other brings it to the front',
      (elements) =>
        elements.map((e) => (e.id === 'x' ? changed(e, { strokeColor: '#e03131' }, 7002) : e)),
      (elements) => [...elements.filter((e) => e.id !== 'x'), changed(X, { index: 'a2' }, 7001)],
      [changed(X, { index: 'a2' }, 7001), Y_SHAPE],
    ],
  ])(
    'keeps the board readable when %s, and settles on the Excalidraw winner',
    (_label, first, second, expected) => {
      const docs = peers(boardText([X, Y_SHAPE]), [1, 2]);
      write(docs[0], first);
      write(docs[1], second);
      sync(docs);

      const merged = textOf(docs[0]);
      expect(readable(merged).elements).toEqual(expect.arrayContaining(expected));
      expect(readable(merged).elements).toHaveLength(expected.length);

      settles(docs, 3);
      expect(textOf(docs[1])).toBe(textOf(docs[0]));
      expect(strictElements(textOf(docs[0]))).toEqual(expect.arrayContaining(expected));
      expect(strictElements(textOf(docs[0]))).toHaveLength(expected.length);
    },
  );

  test('keeps the board readable when an agent recolors a shape a person is dragging', () => {
    const docs = peers(boardText([X, Y_SHAPE]), [1, 2]);
    write(docs[0], (elements) =>
      elements.map((e) => (e.id === 'x' ? changed(e, { x: 70 }, 7001) : e)),
    );
    agentWrites(docs[1], (elements) =>
      elements.map((e) => (e.id === 'x' ? { ...e, strokeColor: '#e03131' } : e)),
    );
    sync(docs);

    expect(readable(textOf(docs[0])).elements).toEqual([changed(X, { x: 70 }, 7001), Y_SHAPE]);
    settles(docs, 3);
    expect(strictElements(textOf(docs[1]))).toEqual([changed(X, { x: 70 }, 7001), Y_SHAPE]);
  });

  test('replaces only the changed element when two people edit different elements', () => {
    const docs = peers(boardText([X, Y_SHAPE]), [1, 2]);
    write(docs[0], (elements) => elements.map((e) => (e.id === 'x' ? changed(e, { x: 5 }, 1) : e)));
    write(docs[1], (elements) => elements.map((e) => (e.id === 'y' ? changed(e, { x: 9 }, 2) : e)));
    sync(docs);

    expect(strictElements(textOf(docs[0]))).toEqual([
      changed(X, { x: 5 }, 1),
      changed(Y_SHAPE, { x: 9 }, 2),
    ]);
  });
});

describe("two people changing a board's canvas settings or images at the same moment", () => {
  test('keeps the board readable when both change the background, and settles on one colour', () => {
    const docs = peers(boardText([X, Y_SHAPE]), [1, 2]);
    writeBoard(docs[0], background('#000000'));
    writeBoard(docs[1], background('#ff0000'));
    sync(docs);

    const shown = readable(textOf(docs[0])).appState;
    expect(['#000000', '#ff0000']).toContain(shown.viewBackgroundColor);
    expect(shown.gridSize).toBe(20);
    settles(docs, 3);
    expect(textOf(docs[1])).toBe(textOf(docs[0]));
    expect((JSON.parse(textOf(docs[0])) as Board).appState).toEqual(shown);
  });

  test('keeps both images when two people add the first images at the same moment', () => {
    const docs = peers(boardText([X]), [1, 2]);
    writeBoard(docs[0], withImage(imageFile('first')));
    writeBoard(docs[1], withImage(imageFile('second')));
    sync(docs);

    const expected = { first: imageFile('first'), second: imageFile('second') };
    expect(readable(textOf(docs[0])).files).toEqual(expected);
    settles(docs, 3);
    expect((JSON.parse(textOf(docs[1])) as Board).files).toEqual(expected);
  });

  test('keeps the board readable when an agent changes the background a person is changing', () => {
    const docs = peers(boardText([X, Y_SHAPE]), [1, 2]);
    writeBoard(docs[0], background('#000000'));
    agentWritesBoard(docs[1], background('#ff0000'));
    sync(docs);

    expect(['#000000', '#ff0000']).toContain(
      readable(textOf(docs[0])).appState.viewBackgroundColor,
    );
    settles(docs, 3);
    expect(textOf(docs[1])).toBe(textOf(docs[0]));
  });
});

describe('two people locking multi-selections at the same moment', () => {
  test.each([
    ['none was locked yet', {}],
    ['one was already locked', { g0: true }],
  ])('keeps both locks when %s', (_label, locked) => {
    const lockedBoard = (text: string) => {
      const board = JSON.parse(text) as Board;
      return JSON.stringify(
        { ...board, appState: { ...board.appState, lockedMultiSelections: locked } },
        null,
        2,
      );
    };
    const lock =
      (group: string): BoardEdit =>
      (board) => {
        const appState = board.appState as Board['appState'] & {
          lockedMultiSelections: Record<string, boolean>;
        };
        return {
          ...board,
          appState: {
            ...appState,
            lockedMultiSelections: { ...appState.lockedMultiSelections, [group]: true },
          },
        };
      };
    const docs = peers(lockedBoard(boardText([X])), [1, 2]);
    writeBoard(docs[0], lock('g1'));
    writeBoard(docs[1], lock('g2'));
    sync(docs);
    settles(docs, 3);

    const settled = JSON.parse(textOf(docs[0])) as {
      appState: { lockedMultiSelections: Record<string, boolean> };
    };
    expect(settled.appState.lockedMultiSelections).toEqual({ ...locked, g1: true, g2: true });
  });
});

describe('two people saving the same image entry at the same moment', () => {
  test('keeps the board readable and settles on one copy of the entry', () => {
    const svg = (dataURL: string): BoardFile => ({
      ...imageFile('pic'),
      mimeType: 'image/svg+xml',
      dataURL,
    });
    const docs = peers(boardText([X]), [1, 2]);
    writeBoard(docs[0], withImage(svg('data:image/svg+xml;base64,AAA')));
    sync(docs);
    writeBoard(docs[0], withImage(svg('data:image/svg+xml;base64,BBB')));
    writeBoard(docs[1], withImage(svg('data:image/svg+xml;base64,CCC')));
    sync(docs);

    expect(['data:image/svg+xml;base64,BBB', 'data:image/svg+xml;base64,CCC']).toContain(
      readable(textOf(docs[0])).files.pic.dataURL,
    );
    settles(docs, 3);
    expect(textOf(docs[1])).toBe(textOf(docs[0]));
  });
});

describe('an unlock after two people locked the same multi-selection at the same moment', () => {
  test('unlocks it', () => {
    type Locked = Board & { appState: { lockedMultiSelections: Record<string, boolean> } };
    const setLocks =
      (locks: Record<string, boolean>): BoardEdit =>
      (board) => ({ ...board, appState: { ...board.appState, lockedMultiSelections: locks } });
    const docs = peers(boardText([X]), [1, 2]);
    writeBoard(docs[0], setLocks({ g0: true }));
    sync(docs);
    writeBoard(docs[0], setLocks({ g0: true, g1: true }));
    writeBoard(docs[1], setLocks({ g0: true, g1: true }));
    sync(docs);
    settles(docs, 3);
    writeBoard(docs[0], setLocks({ g0: true }));

    const unlocked = JSON.parse(textOf(docs[0])) as Locked;
    expect(unlocked.appState.lockedMultiSelections).toEqual({ g0: true });
  });
});

describe('a save that adds a canvas setting whose value is null', () => {
  test('writes the setting', () => {
    const doc = new Y.Doc();
    const text = doc.getText('source');
    text.insert(0, boardText([X]));
    const before = readable(text.toString());
    const plan = planExcalidrawSourceUpdate(
      text.toString(),
      JSON.stringify(before),
      JSON.stringify({ ...before, appState: { ...before.appState, frameRendering: null } }),
    );

    expect(plan).toBeDefined();
    expect(applyExcalidrawSourcePlan(text, plan as NonNullable<typeof plan>)).toBe(true);
    expect(JSON.parse(text.toString()).appState).toHaveProperty('frameRendering', null);
  });
});

describe('a save to a board that holds one canvas setting twice', () => {
  test('writes the setting once, replacing both copies', () => {
    const doc = new Y.Doc();
    const text = doc.getText('source');
    text.insert(
      0,
      '{"type":"excalidraw","elements":[],"appState":{"viewBackgroundColor":"#000000","gridSize":20,"viewBackgroundColor":"#ff0000"},"files":{}}',
    );
    const before = readable(text.toString());
    const plan = planExcalidrawSourceUpdate(
      text.toString(),
      JSON.stringify(before),
      JSON.stringify(background('#00ff00')(before)),
    );

    expect(plan).toBeDefined();
    expect(applyExcalidrawSourcePlan(text, plan as NonNullable<typeof plan>)).toBe(true);
    expect(text.toString()).toBe(
      '{"type":"excalidraw","elements":[],"appState":{"gridSize":20,"viewBackgroundColor":"#00ff00"},"files":{}}',
    );
  });
});

describe('reading board text that a race left behind', () => {
  const left = '{"id":"x","seed":7,"version":2,"versionNonce":9}';
  const right = '{"id":"x","seed":7,"version":3,"versionNonce":99}';
  const other = '{"id":"y","seed":8,"version":1,"versionNonce":1}';

  test.each([
    ['two copies with no comma between them', `{"elements":[${left}${right},${other}]}`],
    ['a doubled comma', `{"elements":[${right},,${other}]}`],
    ['a leading comma', `{"elements":[,${right},${other}]}`],
    ['a trailing comma', `{"elements":[${right},${other},]}`],
  ])('reads %s and repairs it into valid JSON', (_label, source) => {
    const reading = parseExcalidrawSource(source);

    expect(reading?.value).toEqual({ elements: [JSON.parse(right), JSON.parse(other)] });
    expect(reading?.repair?.before).toBe(source);
    expect(JSON.parse(reading?.repair?.after ?? '')).toEqual(reading?.value);
  });

  test.each([
    [
      'the higher version',
      '{"id":"x","version":3,"versionNonce":50}',
      '{"id":"x","version":4,"versionNonce":90}',
      1,
    ],
    [
      'the lower versionNonce at the same version',
      '{"id":"x","version":4,"versionNonce":90}',
      '{"id":"x","version":4,"versionNonce":50}',
      1,
    ],
    [
      'the first copy on an exact tie',
      '{"id":"x","version":4,"versionNonce":50,"x":1}',
      '{"id":"x","version":4,"versionNonce":50,"x":2}',
      0,
    ],
    [
      'a copy with a version over one with none, as Excalidraw counts a missing version as 1',
      '{"id":"x"}',
      '{"id":"x","version":2}',
      1,
    ],
  ])('keeps %s', (_label, first, second, winner) => {
    const reading = parseExcalidrawSource(`{"elements":[${first}${second}]}`);

    expect(reading?.value).toEqual({ elements: [JSON.parse([first, second][winner])] });
  });

  test('keeps the last copy of a canvas setting a race wrote twice', () => {
    const source =
      '{"elements":[],"appState":{"viewBackgroundColor":"#000000""viewBackgroundColor":"#ff0000","gridSize":20}}';
    const reading = parseExcalidrawSource(source);

    expect(reading?.value).toEqual({
      elements: [],
      appState: { viewBackgroundColor: '#ff0000', gridSize: 20 },
    });
    expect(reading?.repair?.after).toBe(
      '{"elements":[],"appState":{"viewBackgroundColor":"#ff0000","gridSize":20}}',
    );
  });

  test('keeps both entries a race added to an empty map inside a canvas setting', () => {
    const reading = parseExcalidrawSource(
      '{"elements":[],"appState":{"lockedMultiSelections":{"g1":true"g2":true},"gridSize":20}}',
    );

    expect(reading?.repair?.after).toBe(
      '{"elements":[],"appState":{"lockedMultiSelections":{"g1":true,"g2":true},"gridSize":20}}',
    );
  });

  test('keeps both images a race left without a comma between them', () => {
    const first = JSON.stringify(imageFile('first'));
    const second = JSON.stringify(imageFile('second'));
    const reading = parseExcalidrawSource(
      `{"elements":[],"files":{"first":${first}"second":${second}}}`,
    );

    expect(reading?.value).toEqual({
      elements: [],
      files: { first: imageFile('first'), second: imageFile('second') },
    });
    expect(reading?.repair?.after).toBe(
      `{"elements":[],"files":{"first":${first},"second":${second}}}`,
    );
  });

  test('keeps the board formatting when it repairs a pretty-printed board', () => {
    const board = boardText([X, Y_SHAPE]);
    const xText = JSON.stringify(X, null, 2).replaceAll('\n', '\n    ');
    const newer = JSON.stringify(changed(X, { x: 5 }, 1), null, 2).replaceAll('\n', '\n    ');
    const raced = board.replace(xText, `${xText}${newer}`);

    expect(parseExcalidrawSource(raced)?.repair?.after).toBe(board.replace(xText, newer));
  });

  test('puts a comma and line break between two elements a race left touching', () => {
    const board = boardText([X, Y_SHAPE]);
    const raced = board.replace('},\n    {', '}{');

    expect(parseExcalidrawSource(raced)?.repair?.after).toBe(board);
  });

  test('keeps a byte order mark in front of the repaired text', () => {
    const source = `﻿{"elements":[${left}${right}]}`;

    expect(parseExcalidrawSource(source)?.repair?.after).toBe(`﻿{"elements":[${right}]}`);
  });

  test('repairs valid text that holds two copies of one element', () => {
    const reading = parseExcalidrawSource(`{"elements":[${left},${right},${other}]}`);

    expect(reading?.value).toEqual({ elements: [JSON.parse(right), JSON.parse(other)] });
    expect(reading?.repair?.after).toBe(`{"elements":[${right},${other}]}`);
  });

  test('leaves valid text alone when two different shapes share an id', () => {
    const source = '{"elements":[{"id":"x","seed":1,"version":2},{"id":"x","seed":2,"version":5}]}';

    expect(parseExcalidrawSource(source)).toEqual({ value: JSON.parse(source), repair: null });
  });

  test('leaves valid text alone when two shapes without a seed share an id', () => {
    const source = '{"elements":[{"id":"x","x":1,"version":2},{"id":"x","x":2,"version":5}]}';

    expect(parseExcalidrawSource(source)).toEqual({ value: JSON.parse(source), repair: null });
  });

  test('keeps both shapes when a race leaves two different shapes sharing an id', () => {
    const first = '{"id":"x","seed":1,"version":2}';
    const second = '{"id":"x","seed":2,"version":5}';

    expect(parseExcalidrawSource(`{"elements":[${first}${second}]}`)?.repair?.after).toBe(
      `{"elements":[${first},${second}]}`,
    );
  });

  test.each([
    ['a value split inside an element', '{"elements":[{"id":"x","x":5070"70"}]}'],
    ['text between elements that is not a separator', `{"elements":[${left} junk ${other}]}`],
    ['an element that is not an object', `{"elements":[${left}1,${other}]}`],
    ['a comment between elements', `{"elements":[${left},/* note */${other}]}`],
    ['damage outside the elements, settings and images', `{"elements":[${left}],"source":"a""b"}`],
    ['text between two canvas settings', '{"elements":[],"appState":{"a":1 junk "b":2}}'],
    ['a canvas setting whose value was split', '{"elements":[],"appState":{"a":"#000""#fff"}}'],
    [
      'a repairable shape race beside images that cannot be repaired',
      `{"elements":[${left}${right}],"files":{"f":{"id":"f" "x"}}}`,
    ],
    ['a truncated save', boardText([X, Y_SHAPE]).slice(0, 200)],
  ])('refuses to read %s', (_label, source) => {
    expect(parseExcalidrawSource(source)).toBeUndefined();
  });
});

type Operation =
  | {
      readonly kind: 'edit';
      readonly pick: number;
      readonly x: number;
      readonly color: number;
      readonly bump: number;
      readonly nonce: number;
    }
  | { readonly kind: 'delete'; readonly pick: number }
  | { readonly kind: 'add'; readonly at: number; readonly nonce: number }
  | { readonly kind: 'move'; readonly pick: number; readonly at: number; readonly nonce: number }
  | { readonly kind: 'background'; readonly color: number }
  | { readonly kind: 'image' };

const BACKGROUNDS = ['#ffffff', '#000000', '#ff0000', '#00ff00'];

interface Submitted {
  readonly elements: BoardElement[];
  readonly backgrounds: Set<string>;
  readonly files: Map<string, BoardFile>;
}

const operation: fc.Arbitrary<Operation> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('edit' as const),
      pick: fc.nat(),
      x: fc.integer({ min: -500, max: 500 }),
      color: fc.nat({ max: COLORS.length - 1 }),
      bump: fc.integer({ min: 1, max: 2 }),
      nonce: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('delete' as const), pick: fc.nat() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('add' as const),
      at: fc.nat(),
      nonce: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('move' as const),
      pick: fc.nat(),
      at: fc.nat(),
      nonce: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('background' as const),
      color: fc.nat({ max: BACKGROUNDS.length - 1 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('image' as const) }) },
);

type Step =
  | { readonly kind: 'write'; readonly peer: number; readonly operation: Operation }
  | { readonly kind: 'deliver'; readonly from: number; readonly to: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant('write' as const), peer: fc.nat({ max: 3 }), operation }),
  fc.record({
    kind: fc.constant('deliver' as const),
    from: fc.nat({ max: 3 }),
    to: fc.nat({ max: 3 }),
  }),
);

const race = fc.record({
  elementCount: fc.integer({ min: 1, max: 4 }),
  clientIds: fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 2, maxLength: 4 }),
  firstPeerIsAgent: fc.boolean(),
  lastPeerReadsOnly: fc.boolean(),
  steps: fc.array(step, { minLength: 4, maxLength: 24 }),
});

function applied(
  operationToApply: Operation,
  board: Board,
  newId: () => string,
  submitted: Submitted,
  deleted: Set<string>,
): Board {
  if (operationToApply.kind === 'background') {
    const color = BACKGROUNDS[operationToApply.color];
    submitted.backgrounds.add(color);
    return background(color)(board);
  }
  if (operationToApply.kind === 'image') {
    const file = imageFile(`f${newId()}`);
    submitted.files.set(file.id, file);
    return withImage(file)(board);
  }
  return {
    ...board,
    elements: appliedToElements(
      operationToApply,
      board.elements,
      newId,
      submitted.elements,
      deleted,
    ),
  };
}

function appliedToElements(
  operationToApply: Exclude<Operation, { readonly kind: 'background' | 'image' }>,
  elements: readonly BoardElement[],
  newId: () => string,
  submitted: BoardElement[],
  deleted: Set<string>,
): readonly BoardElement[] {
  if (elements.length === 0 || operationToApply.kind === 'add') {
    const at = operationToApply.kind === 'add' ? operationToApply.at % (elements.length + 1) : 0;
    const added = {
      ...shape(newId(), 9),
      versionNonce: operationToApply.kind === 'add' ? operationToApply.nonce : 1,
    };
    submitted.push(added);
    return [...elements.slice(0, at), added, ...elements.slice(at)];
  }
  const target = elements[operationToApply.pick % elements.length];
  const rest = elements.filter((element) => element.id !== target.id);
  switch (operationToApply.kind) {
    case 'delete':
      deleted.add(target.id);
      return rest;
    case 'edit': {
      const edited = {
        ...changed(
          target,
          { x: operationToApply.x, strokeColor: COLORS[operationToApply.color] },
          operationToApply.nonce,
        ),
        version: target.version + operationToApply.bump,
      };
      submitted.push(edited);
      return elements.map((element) => (element.id === target.id ? edited : element));
    }
    case 'move': {
      const moved = changed(
        target,
        { index: `m${operationToApply.nonce}` },
        operationToApply.nonce,
      );
      submitted.push(moved);
      const at = operationToApply.at % (rest.length + 1);
      return [...rest.slice(0, at), moved, ...rest.slice(at)];
    }
  }
}

function expectOneSubmittedVersionOfEach(text: string, submitted: Submitted): void {
  const reading = parseExcalidrawSource(text);
  if (reading === undefined) throw new Error(`a race left unreadable text:\n${text}`);
  const board = reading.value as Board;
  expect(new Set(board.elements.map((element) => element.id)).size).toBe(board.elements.length);
  for (const element of board.elements) {
    expect(submitted.elements.some((version) => isDeepStrictEqual(version, element))).toBe(true);
  }
  expect(submitted.backgrounds.has(board.appState.viewBackgroundColor)).toBe(true);
  for (const [id, file] of Object.entries(board.files)) {
    expect(file).toEqual(submitted.files.get(id));
  }
}

describe('any number of people racing edits, deletes, adds and moves on one board', () => {
  test("settles when peers repair a race before they see each other's edits", () => {
    const shared = shape('e', 0);
    const drawn = shape('n', 9);
    const docs = peers(boardText([shared]), [1, 2, 3]);
    write(docs[0], () => []);
    write(docs[0], () => [drawn]);
    write(docs[1], (elements) => elements.map((e) => changed(e, { x: 10 }, 111)));
    write(docs[2], (elements) => elements.map((e) => changed(e, { x: 20 }, 222)));
    for (const to of [docs[1], docs[2]]) {
      deliver(docs[0], to);
      repairAsAnEditorDoes(to);
    }

    settles(docs, 4);
    expect(strictElements(textOf(docs[0]))).toEqual(
      expect.arrayContaining([drawn, changed(shared, { x: 10 }, 111)]),
    );
    expect(strictElements(textOf(docs[0]))).toHaveLength(2);
  });

  test('always reads one submitted version of each element, and settles on valid JSON', () => {
    fc.assert(
      fc.property(fc.noBias(race), (scenario) => {
        const { elementCount, clientIds, firstPeerIsAgent, lastPeerReadsOnly, steps } = scenario;
        const initial = Array.from({ length: elementCount }, (_, position) =>
          shape(`e${position}`, position),
        );
        const submitted: Submitted = {
          elements: [...initial],
          backgrounds: new Set(['#ffffff']),
          files: new Map(),
        };
        const docs = peers(boardText(initial), clientIds);
        const agent = firstPeerIsAgent ? docs[0] : undefined;
        const readsOnly =
          lastPeerReadsOnly && docs.length > (agent === undefined ? 1 : 2)
            ? docs.at(-1)
            : undefined;
        const editors = docs.filter((doc) => doc !== agent && doc !== readsOnly);
        const deleted = new Set<string>();
        let added = 0;
        const newId = () => `n${added++}`;
        try {
          for (const next of steps) {
            if (next.kind === 'write') {
              const writer = docs[next.peer % docs.length];
              const edit: BoardEdit = (board) =>
                applied(next.operation, board, newId, submitted, deleted);
              if (writer === agent) {
                if (parseExcalidrawSource(textOf(writer))?.repair === null) {
                  agentWritesBoard(writer, edit);
                }
              } else if (editors.includes(writer)) {
                writeBoard(writer, edit);
              }
            } else {
              const from = docs[next.from % docs.length];
              const to = docs[next.to % docs.length];
              if (from === to) continue;
              deliver(from, to);
              if (editors.includes(to)) repairAsAnEditorDoes(to);
            }
            for (const doc of docs) expectOneSubmittedVersionOfEach(textOf(doc), submitted);
          }

          expect(settles(docs, 4, editors)).toBeLessThanOrEqual(4);
          for (const doc of docs) expect(textOf(doc)).toBe(textOf(docs[0]));
          const settled = strictElements(textOf(docs[0]));
          expect(new Set(settled.map((element) => element.id)).size).toBe(settled.length);
          expectOneSubmittedVersionOfEach(textOf(docs[0]), submitted);
          const settledIds = new Set(settled.map((element) => element.id));
          for (const { id } of submitted.elements) {
            if (!deleted.has(id)) expect(settledIds.has(id)).toBe(true);
          }
          const settledFiles = (JSON.parse(textOf(docs[0])) as Board).files;
          for (const id of submitted.files.keys()) expect(settledFiles).toHaveProperty(id);
        } finally {
          for (const doc of docs) doc.destroy();
        }
      }),
      { numRuns: 1500, seed: 12920 },
    );
  });
});

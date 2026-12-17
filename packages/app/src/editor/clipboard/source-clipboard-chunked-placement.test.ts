import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import * as Y from 'yjs';
import { pasteChunkedIntoSource, type SourcePasteView } from './source-clipboard.ts';

const PREFIX = 'prefix|';
const SUFFIX = '|suffix';
const CHUNK_1 = 'a0a1a2a3';
const CHUNK_2 = 'b0b1b2b3';
const CHUNK_3 = 'c0c1c2c3';
const PASTE = CHUNK_1 + CHUNK_2 + CHUNK_3;
const EDITOR_ORIGIN = Object.freeze({ source: 'test-editor-binding' });
const RELAY_ORIGIN = Object.freeze({ source: 'test-relay' });

interface Harness {
  ydoc: Y.Doc;
  ytext: Y.Text;
  view: SourcePasteView;
  peerText: Y.Text;
  seenAtYield: string[];
  paste: (steps: ReadonlyArray<() => void>) => Promise<void>;
}

function viewOver(ydoc: Y.Doc, ytext: Y.Text): SourcePasteView {
  return {
    state: {
      get doc() {
        return { length: ytext.length };
      },
      sliceDoc: (from = 0, to = ytext.length) => ytext.toString().slice(from, to),
    },
    dispatch: ({ changes: { from, to, insert } }) => {
      ydoc.transact(() => {
        if (to > from) ytext.delete(from, to - from);
        if (insert.length > 0) ytext.insert(from, insert);
      }, EDITOR_ORIGIN);
    },
  };
}

function editorTextOf(raw: string): string {
  return raw.replace(/\r\n|\r|\n/g, '\n');
}

function rawIndexOf(raw: string, editorPosition: number): number {
  let index = 0;
  for (let position = 0; position < editorPosition; position++) {
    index += raw.startsWith('\r\n', index) ? 2 : 1;
  }
  return index;
}

function lineBreakJoiningViewOver(ydoc: Y.Doc, ytext: Y.Text): SourcePasteView {
  return {
    state: {
      get doc() {
        return { length: editorTextOf(ytext.toString()).length };
      },
      sliceDoc: (from, to) => editorTextOf(ytext.toString()).slice(from, to),
    },
    dispatch: ({ changes: { from, to, insert } }) => {
      const raw = ytext.toString();
      const rawFrom = rawIndexOf(raw, from);
      const rawTo = rawIndexOf(raw, to);
      ydoc.transact(() => {
        if (rawTo > rawFrom) ytext.delete(rawFrom, rawTo - rawFrom);
        if (insert.length > 0) ytext.insert(rawFrom, insert);
      }, EDITOR_ORIGIN);
    },
  };
}

function relay(from: Y.Doc, to: Y.Doc): void {
  from.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== RELAY_ORIGIN) Y.applyUpdate(to, update, RELAY_ORIGIN);
  });
}

interface HarnessOptions {
  initial?: string;
  from?: number;
  to?: number;
  markdown?: string;
  chunkSizeBytes?: number;
  viewFor?: (ydoc: Y.Doc, ytext: Y.Text) => SourcePasteView;
}

function createHarness({
  initial = PREFIX + SUFFIX,
  from = PREFIX.length,
  to = from,
  markdown = PASTE,
  chunkSizeBytes = CHUNK_1.length,
  viewFor = viewOver,
}: HarnessOptions = {}): Harness {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, initial);
  const peerDoc = new Y.Doc();
  Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(ydoc));
  relay(ydoc, peerDoc);
  relay(peerDoc, ydoc);
  const peerText = peerDoc.getText('source');
  const view = viewFor(ydoc, ytext);
  const seenAtYield: string[] = [];

  const paste = (steps: ReadonlyArray<() => void>): Promise<void> => {
    let yields = 0;
    return pasteChunkedIntoSource({
      view,
      deps: { ydoc, ytext, documentPath: 'chunked-placement.md' },
      from,
      to,
      markdown,
      html: '<p>pasted</p>',
      source: 'generic',
      chunking: {
        thresholdBytes: 0,
        chunkSizeBytes,
        yieldFn: async () => {
          seenAtYield.push(ytext.toString());
          steps[yields]?.();
          yields++;
        },
      },
    });
  };

  return { ydoc, ytext, view, peerText, seenAtYield, paste };
}

function typeAtCaret(view: SourcePasteView, caret: number, text: string): void {
  view.dispatch({ changes: { from: caret, to: caret, insert: text }, userEvent: 'input.type' });
}

function failNextPasteWrite(ytext: Y.Text): void {
  vi.spyOn(ytext, 'insert').mockImplementationOnce(() => {
    throw new Error('injected write failure');
  });
}

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedChunkedInsertFailure(): boolean {
  return warn.mock.calls.some(
    (call) => typeof call[0] === 'string' && call[0].includes('clipboard-chunked-insert-failed'),
  );
}

describe('chunked Source paste keeps its chunks together where it was pasted', () => {
  test('a keystroke at the paste start between chunks lands before the whole pasted block', async () => {
    const h = createHarness();
    await h.paste([() => typeAtCaret(h.view, PREFIX.length, 'typed')]);

    expect(h.seenAtYield[0]).toBe(PREFIX + CHUNK_1 + SUFFIX);
    expect(h.ytext.toString()).toBe(`${PREFIX}typed${PASTE}${SUFFIX}`);
  });

  test('an edit before the paste between chunks shifts where later chunks land', async () => {
    const h = createHarness();
    await h.paste([() => typeAtCaret(h.view, 0, 'EDIT')]);

    expect(h.seenAtYield[0]).toBe(PREFIX + CHUNK_1 + SUFFIX);
    expect(h.ytext.toString()).toBe(`EDIT${PREFIX}${PASTE}${SUFFIX}`);
  });

  test('a peer insertion inside the written run does not split later chunks from the last written one', async () => {
    const h = createHarness();
    await h.paste([() => h.peerText.insert(PREFIX.length + 4, 'PEER')]);

    expect(h.seenAtYield[0]).toBe(PREFIX + CHUNK_1 + SUFFIX);
    expect(h.ytext.toString()).toBe(
      `${PREFIX}${CHUNK_1.slice(0, 4)}PEER${CHUNK_1.slice(4)}${CHUNK_2}${CHUNK_3}${SUFFIX}`,
    );
    expect(h.peerText.toString()).toBe(h.ytext.toString());
  });
});

describe('a failed chunked Source paste removes exactly the pasted characters that survive', () => {
  test('rollback after a keystroke at the paste start keeps the typed text and the suffix', async () => {
    const h = createHarness();
    await h.paste([
      () => typeAtCaret(h.view, PREFIX.length, 'typed'),
      () => failNextPasteWrite(h.ytext),
    ]);

    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(h.ytext.toString()).toBe(`${PREFIX}typed${SUFFIX}`);
  });

  test('rollback after a peer deletes pasted text leaves the original suffix intact', async () => {
    const h = createHarness();
    await h.paste([
      () => h.peerText.delete(PREFIX.length + 2, 4),
      () => failNextPasteWrite(h.ytext),
    ]);

    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(h.ytext.toString()).toBe(PREFIX + SUFFIX);
  });

  test('rollback after a peer inserts between surviving pasted characters keeps the peer text', async () => {
    const h = createHarness();
    await h.paste([
      () => h.peerText.insert(PREFIX.length + 4, 'PEER'),
      () => failNextPasteWrite(h.ytext),
    ]);

    expect(h.seenAtYield[1]).toBe(
      `${PREFIX}${CHUNK_1.slice(0, 4)}PEER${CHUNK_1.slice(4)}${CHUNK_2}${SUFFIX}`,
    );
    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(h.ytext.toString()).toBe(`${PREFIX}PEER${SUFFIX}`);
  });
});

describe('a failed chunked Source paste puts back the original line-ending bytes', () => {
  test('rollback of a paste over a selection between a bare CR and an LF restores the selection between them', async () => {
    const original = 'p\r\na\rQ\nb\r\n';
    const h = createHarness({
      initial: original,
      from: 4,
      to: 5,
      markdown: CHUNK_1 + CHUNK_2,
      viewFor: lineBreakJoiningViewOver,
    });
    expect(h.view.state.sliceDoc(4, 5)).toBe('Q');

    await h.paste([() => failNextPasteWrite(h.ytext)]);

    expect(h.seenAtYield[0]).toBe(`p\r\na\r${CHUNK_1}\nb\r\n`);
    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(h.ytext.toString()).toBe(original);
  });

  test('rollback keeps a CR that a peer deletion left beside a pasted LF', async () => {
    const h = createHarness({
      initial: 'P\rQ',
      from: 3,
      markdown: 'A\nBCDEFG',
      chunkSizeBytes: 4,
      viewFor: lineBreakJoiningViewOver,
    });

    await h.paste([
      () => {
        h.peerText.delete(2, 2);
        failNextPasteWrite(h.ytext);
      },
    ]);

    expect(h.seenAtYield[0]).toBe('P\rQA\nBC');
    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(h.ytext.toString()).toBe('P\r');
  });
});

describe('undo after a failed chunked Source paste', () => {
  test('undo after the rollback of a paste over a selection does not put the selection back twice', async () => {
    const original = `${PREFIX}Q${SUFFIX}`;
    const h = createHarness({ initial: original, to: PREFIX.length + 1 });
    const undoManager = new Y.UndoManager(h.ytext);
    undoManager.addTrackedOrigin(EDITOR_ORIGIN);

    await h.paste([() => failNextPasteWrite(h.ytext)]);
    expect(loggedChunkedInsertFailure()).toBe(true);
    expect(h.ytext.toString()).toBe(original);

    undoManager.undo();
    expect(h.ytext.toString()).toBe(original);
  });
});

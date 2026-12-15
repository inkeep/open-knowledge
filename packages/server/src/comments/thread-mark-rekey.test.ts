import { COMMENT_THREAD_MARK_NAME, findCommentThreadRanges } from '@inkeep/openknowledge-core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { mdManager, schema } from '../md-manager.ts';
import {
  commentThreadIdsInUpdates,
  commentThreadMarkKey,
  rewriteCommentThreadMarks,
  rewriteDocumentLineage,
} from './thread-mark-rekey.ts';

const OLD_THREAD = '0b7f1a52-3c9e-4d2b-9a61-7e5f0c4d8b12';
const NEW_THREAD = 'thr_01jq3k8x9m2n4p6r7s5t0v1w2z';
const OTHER_OLD_THREAD = '5d0c2e81-77a4-4f3b-8c19-2a6e9b0f4d73';
const OTHER_NEW_THREAD = 'thr_01jq3k8x9m2n4p6r7s5t0v1w30';
const STRANGER_THREAD = '9e4a6b13-0c58-4d7e-b2f9-61a3c8d5e047';

function parse(markdown: string): PmNode {
  return schema.nodeFromJSON(mdManager.parse(markdown));
}

function rangeOf(doc: PmNode, phrase: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null || !node.isText || node.text == null) return true;
    const at = node.text.indexOf(phrase);
    if (at !== -1) found = { from: pos + at, to: pos + at + phrase.length };
    return true;
  });
  if (found === null) throw new Error(`phrase not found: ${phrase}`);
  return found;
}

function imagePosition(doc: PmNode): number {
  let at: number | null = null;
  doc.descendants((node, pos) => {
    if (at === null && node.type.name === 'image') at = pos;
    return true;
  });
  if (at === null) throw new Error('no image node in fixture');
  return at;
}

function threadMark(threadId: string) {
  return schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId });
}

function markPhrase(doc: PmNode, phrase: string, threadId: string): PmNode {
  const { from, to } = rangeOf(doc, phrase);
  return new Transform(doc).addMark(from, to, threadMark(threadId)).doc;
}

function markImage(doc: PmNode, threadId: string): PmNode {
  const at = imagePosition(doc);
  return new Transform(doc).addMark(at, at + 1, threadMark(threadId)).doc;
}

function unmarkImage(doc: PmNode): PmNode {
  const at = imagePosition(doc);
  return new Transform(doc).removeMark(at, at + 1, schema.marks[COMMENT_THREAD_MARK_NAME]).doc;
}

interface Recording {
  readonly doc: Y.Doc;
  readonly updates: Uint8Array[];
  write(node: PmNode): void;
}

function recordDocument(): Recording {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => {
    updates.push(update);
  });
  const fragment = doc.getXmlFragment('default');
  return {
    doc,
    updates,
    write(node) {
      doc.transact(() => {
        updateYFragment(doc, fragment, node, { mapping: new Map(), isOMark: new Map() });
      });
    },
  };
}

function replay(updates: readonly Uint8Array[]): PmNode {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema);
}

function anchoredText(doc: PmNode): { threadId: string; text: string }[] {
  return findCommentThreadRanges(doc).map((range) => ({
    threadId: range.threadId,
    text: doc.textBetween(range.from, range.to),
  }));
}

function anchoredNodeTypes(doc: PmNode): { threadId: string; nodeType: string | undefined }[] {
  return findCommentThreadRanges(doc).map((range) => ({
    threadId: range.threadId,
    nodeType: doc.nodeAt(range.from)?.type.name,
  }));
}

interface DecodedItemView {
  readonly parentSub: string | null;
  readonly origin: Y.ID | null;
  readonly formatKey: string | null;
  readonly formatValue: unknown;
  readonly anyValues: readonly unknown[] | null;
}

function itemViews(update: Uint8Array): DecodedItemView[] {
  const views: DecodedItemView[] = [];
  for (const struct of Y.decodeUpdate(update).structs) {
    if (!(struct instanceof Y.Item)) continue;
    const { content } = struct;
    views.push({
      parentSub: struct.parentSub,
      origin: struct.origin,
      formatKey: content instanceof Y.ContentFormat ? content.key : null,
      formatValue: content instanceof Y.ContentFormat ? content.value : undefined,
      anyValues: content instanceof Y.ContentAny ? content.arr : null,
    });
  }
  return views;
}

function decodedText(updates: readonly Uint8Array[]): string {
  return JSON.stringify(updates.flatMap(itemViews));
}

function structShapes(update: Uint8Array): string[] {
  return Y.decodeUpdate(update).structs.map(
    (struct) =>
      `${struct.constructor.name}:${struct.id.client}:${struct.id.clock}+${struct.length}`,
  );
}

function deleteSetOf(update: Uint8Array): [number, { clock: number; len: number }[]][] {
  return [...Y.decodeUpdate(update).ds.clients.entries()].map(([client, items]) => [
    client,
    items.map((item) => ({ clock: item.clock, len: item.len })),
  ]);
}

describe('commentThreadMarkKey', () => {
  test.each([OLD_THREAD, OTHER_OLD_THREAD, NEW_THREAD, OTHER_NEW_THREAD, 'thread-1'])(
    'equals the format key y-tiptap writes for a text mark naming %s',
    (threadId) => {
      const recording = recordDocument();
      recording.write(markPhrase(parse('Alpha beta gamma delta.'), 'beta gamma', threadId));

      const formatKeys = recording.updates
        .flatMap(itemViews)
        .flatMap((view) => (view.formatKey === null ? [] : [view.formatKey]));

      expect(new Set(formatKeys)).toEqual(new Set([commentThreadMarkKey({ threadId })]));
    },
  );

  test.each([OLD_THREAD, NEW_THREAD])(
    'names the element attribute y-tiptap writes for an image mark naming %s',
    (threadId) => {
      const recording = recordDocument();
      recording.write(markImage(parse('Before ![alt text](pic.png) after.'), threadId));

      const markAttributes = recording.updates
        .flatMap(itemViews)
        .flatMap((view) => (view.parentSub?.startsWith('ymark:') ? [view.parentSub] : []));

      expect(markAttributes).toEqual([`ymark:${commentThreadMarkKey({ threadId })}`]);
    },
  );
});

describe('rewriteCommentThreadMarks', () => {
  test('re-anchors a thread on text to its new id and leaves no trace of the old one', () => {
    const recording = recordDocument();
    const plain = parse('Intro line.\n\nAlpha beta gamma delta.');
    recording.write(plain);
    recording.write(markPhrase(plain, 'beta gamma', OLD_THREAD));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
    );

    expect(anchoredText(replay(recording.updates))).toEqual([
      { threadId: OLD_THREAD, text: 'beta gamma' },
    ]);
    expect(anchoredText(replay(result.updates))).toEqual([
      { threadId: NEW_THREAD, text: 'beta gamma' },
    ]);
    expect(result.updates).toHaveLength(recording.updates.length);
    expect(result.rewrittenUpdates).toBe(1);
    expect(result.rewrittenMarks).toBe(2);
    expect(result.unknownThreadIds).toEqual([]);
    expect(result.unrecognisedMarkKeys).toEqual([]);
    const rewritten = decodedText(result.updates);
    expect(rewritten).not.toContain(OLD_THREAD);
    expect(rewritten).not.toContain(commentThreadMarkKey({ threadId: OLD_THREAD }));
    expect(commentThreadIdsInUpdates(result.updates)).toEqual([NEW_THREAD]);
  });

  test('re-anchors a thread carried on an image element', () => {
    const recording = recordDocument();
    const plain = parse('Before ![alt text](pic.png) after.');
    recording.write(plain);
    recording.write(markImage(plain, OLD_THREAD));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
    );

    expect(anchoredNodeTypes(replay(recording.updates))).toEqual([
      { threadId: OLD_THREAD, nodeType: 'image' },
    ]);
    expect(anchoredNodeTypes(replay(result.updates))).toEqual([
      { threadId: NEW_THREAD, nodeType: 'image' },
    ]);
    expect(result.rewrittenMarks).toBe(1);
    const rewritten = decodedText(result.updates);
    expect(rewritten).not.toContain(OLD_THREAD);
    expect(rewritten).not.toContain(commentThreadMarkKey({ threadId: OLD_THREAD }));
  });

  test('rewrites a re-applied image mark whose attribute item inherits its key from an earlier update', () => {
    const recording = recordDocument();
    const plain = parse('Before ![alt text](pic.png) after.');
    recording.write(plain);
    const marked = markImage(plain, OLD_THREAD);
    recording.write(marked);
    recording.write(unmarkImage(marked));
    recording.write(marked);

    const reapplied = recording.updates.at(-1);
    if (reapplied === undefined) throw new Error('no updates recorded');
    expect(itemViews(reapplied)).toContainEqual(
      expect.objectContaining({
        parentSub: null,
        origin: expect.anything(),
        anyValues: [{ threadId: OLD_THREAD }],
      }),
    );

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
    );

    expect(anchoredNodeTypes(replay(recording.updates))).toEqual([
      { threadId: OLD_THREAD, nodeType: 'image' },
    ]);
    expect(anchoredNodeTypes(replay(result.updates))).toEqual([
      { threadId: NEW_THREAD, nodeType: 'image' },
    ]);
    expect(result.rewrittenMarks).toBe(2);
    expect(result.unrecognisedMarkKeys).toEqual([]);
    expect(decodedText(result.updates)).not.toContain(OLD_THREAD);
  });

  test('rewrites a closing format that lands in a later update than its opening', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.');
    recording.write(plain);
    recording.write(markPhrase(plain, 'beta', OLD_THREAD));
    recording.write(markPhrase(plain, 'beta gamma', OLD_THREAD));

    const extension = recording.updates.at(-1);
    if (extension === undefined) throw new Error('no updates recorded');
    const extensionFormats = itemViews(extension).filter((view) => view.formatKey !== null);
    expect(extensionFormats).toEqual([
      expect.objectContaining({
        formatKey: commentThreadMarkKey({ threadId: OLD_THREAD }),
        formatValue: null,
      }),
    ]);

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
    );

    expect(anchoredText(replay(recording.updates))).toEqual([
      { threadId: OLD_THREAD, text: 'beta gamma' },
    ]);
    expect(anchoredText(replay(result.updates))).toEqual([
      { threadId: NEW_THREAD, text: 'beta gamma' },
    ]);
    expect(result.rewrittenUpdates).toBe(2);
    expect(decodedText(result.updates)).not.toContain(
      commentThreadMarkKey({ threadId: OLD_THREAD }),
    );
  });

  test('rewrites every mapped thread and keeps unmapped document content intact', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.\n\nBefore ![alt text](pic.png) after.');
    recording.write(plain);
    recording.write(markImage(markPhrase(plain, 'gamma delta', OTHER_OLD_THREAD), OLD_THREAD));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([
        [OLD_THREAD, NEW_THREAD],
        [OTHER_OLD_THREAD, OTHER_NEW_THREAD],
      ]),
    );

    const replayed = replay(result.updates);
    expect(anchoredText(replayed)).toEqual([
      { threadId: OTHER_NEW_THREAD, text: 'gamma delta' },
      { threadId: NEW_THREAD, text: '' },
    ]);
    expect(anchoredNodeTypes(replayed)[1]).toEqual({ threadId: NEW_THREAD, nodeType: 'image' });
    expect(mdManager.serialize(replayed.toJSON())).toBe(
      mdManager.serialize(replay(recording.updates).toJSON()),
    );
    expect(new Set(commentThreadIdsInUpdates(recording.updates))).toEqual(
      new Set([OLD_THREAD, OTHER_OLD_THREAD]),
    );
  });

  test('returns the same bytes for updates that name no mapped thread', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.\n\n- a list item\n\n> quoted line');
    recording.write(plain);
    recording.write(parse('Alpha beta gamma delta epsilon.\n\n- a list item\n\n> quoted line'));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
    );

    expect(result.rewrittenUpdates).toBe(0);
    expect(result.rewrittenMarks).toBe(0);
    result.updates.forEach((update, index) => {
      expect(update).toBe(recording.updates[index]);
    });
  });

  test('round-trips a merged update holding GC and Skip structs byte for byte', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.');
    recording.write(plain);
    const fragment = recording.doc.getXmlFragment('default');
    recording.doc.transact(() => {
      const doomed = new Y.XmlElement('paragraph');
      doomed.insert(0, [new Y.XmlText('short-lived')]);
      fragment.insert(fragment.length, [doomed]);
      fragment.delete(fragment.length - 1, 1);
    });
    recording.write(parse('Alpha beta gamma delta, extended.'));
    recording.write(markPhrase(parse('Alpha beta gamma delta, extended.'), 'beta', OLD_THREAD));
    const [first, withGc, , withMark] = recording.updates;
    if (first === undefined || withGc === undefined || withMark === undefined) {
      throw new Error('expected four recorded updates');
    }
    const merged = Y.mergeUpdates([first, withGc, withMark]);
    const kinds = new Set(Y.decodeUpdate(merged).structs.map((struct) => struct.constructor));
    expect(kinds).toEqual(new Set([Y.Item, Y.GC, Y.Skip]));

    const forward = rewriteCommentThreadMarks([merged], new Map([[OLD_THREAD, NEW_THREAD]]));
    const [rewritten] = forward.updates;
    if (rewritten === undefined) throw new Error('no rewritten update');

    expect(forward.rewrittenMarks).toBe(2);
    expect(structShapes(rewritten)).toEqual(structShapes(merged));
    expect(deleteSetOf(rewritten)).toEqual(deleteSetOf(merged));
    expect(decodedText([rewritten])).not.toContain(OLD_THREAD);

    const back = rewriteCommentThreadMarks([rewritten], new Map([[NEW_THREAD, OLD_THREAD]]));
    expect(back.updates[0]).toEqual(merged);
  });

  test('reports a mark naming an unmapped thread and leaves it untouched', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.\n\nBefore ![alt text](pic.png) after.');
    recording.write(plain);
    recording.write(markImage(markPhrase(plain, 'beta', OLD_THREAD), STRANGER_THREAD));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
    );

    expect(result.unknownThreadIds).toEqual([STRANGER_THREAD]);
    expect(result.unrecognisedMarkKeys).toEqual([]);
    expect(result.rewrittenMarks).toBe(2);
    const replayed = replay(result.updates);
    expect(anchoredNodeTypes(replayed)).toContainEqual({
      threadId: STRANGER_THREAD,
      nodeType: 'image',
    });
    expect(decodedText(result.updates)).toContain(
      `ymark:${commentThreadMarkKey({ threadId: STRANGER_THREAD })}`,
    );
  });

  test('carries a mark on a thread whose id stays the same untouched and does not count it as rewritten', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.\n\nBefore ![alt text](pic.png) after.');
    recording.write(plain);
    recording.write(markImage(markPhrase(plain, 'beta', OLD_THREAD), OTHER_NEW_THREAD));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
      new Set([OTHER_NEW_THREAD]),
    );

    expect(result.unknownThreadIds).toEqual([]);
    expect(result.unrecognisedMarkKeys).toEqual([]);
    expect(result.rewrittenMarks).toBe(2);
    const replayed = replay(result.updates);
    expect(anchoredText(replayed)).toContainEqual({ threadId: NEW_THREAD, text: 'beta' });
    expect(anchoredNodeTypes(replayed)).toContainEqual({
      threadId: OTHER_NEW_THREAD,
      nodeType: 'image',
    });
    expect(new Set(commentThreadIdsInUpdates(result.updates))).toEqual(
      new Set([NEW_THREAD, OTHER_NEW_THREAD]),
    );
  });

  test('a carried thread leaves the updates that only hold its marks as they were', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.');
    recording.write(plain);
    recording.write(markPhrase(plain, 'beta', OTHER_NEW_THREAD));
    recording.write(markPhrase(plain, 'beta gamma', OTHER_NEW_THREAD));
    const carried = new Set([OTHER_NEW_THREAD]);

    const whole = rewriteCommentThreadMarks(recording.updates, new Map(), carried);
    const closingOnly = recording.updates.slice(-1);
    const closing = rewriteCommentThreadMarks(closingOnly, new Map(), carried);

    expect(whole.rewrittenUpdates).toBe(0);
    expect(whole.rewrittenMarks).toBe(0);
    expect(whole.updates).toEqual(recording.updates);
    expect(closing.unrecognisedMarkKeys).toEqual([]);
    expect(closing.unknownThreadIds).toEqual([]);
    expect(closing.updates[0]).toBe(closingOnly[0]);
  });

  test('a thread that is neither re-keyed nor carried is still reported', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.');
    recording.write(plain);
    recording.write(markPhrase(plain, 'beta', OTHER_NEW_THREAD));

    const result = rewriteCommentThreadMarks(
      recording.updates,
      new Map([[OLD_THREAD, NEW_THREAD]]),
      new Set([NEW_THREAD]),
    );

    expect(result.unknownThreadIds).toEqual([OTHER_NEW_THREAD]);
  });

  test('reports a closing format whose thread no opening names and no mapping explains', () => {
    const recording = recordDocument();
    const plain = parse('Alpha beta gamma delta.');
    recording.write(plain);
    recording.write(markPhrase(plain, 'beta', STRANGER_THREAD));
    recording.write(markPhrase(plain, 'beta gamma', STRANGER_THREAD));
    const closingOnly = recording.updates.slice(-1);

    const result = rewriteCommentThreadMarks(closingOnly, new Map([[OLD_THREAD, NEW_THREAD]]));

    expect(result.unrecognisedMarkKeys).toEqual([
      commentThreadMarkKey({ threadId: STRANGER_THREAD }),
    ]);
    expect(result.unknownThreadIds).toEqual([]);
    expect(result.updates[0]).toBe(closingOnly[0]);
  });

  test('reports an element mark whose inherited attribute key lies in an update it was not given', () => {
    const recording = recordDocument();
    const plain = parse('Before ![alt text](pic.png) after.');
    recording.write(plain);
    const marked = markImage(plain, OLD_THREAD);
    recording.write(marked);
    recording.write(unmarkImage(marked));
    recording.write(marked);
    const reappliedOnly = recording.updates.slice(-1);

    const result = rewriteCommentThreadMarks(reappliedOnly, new Map([[OLD_THREAD, NEW_THREAD]]));

    expect(result.unrecognisedMarkKeys).toHaveLength(1);
    expect(result.rewrittenMarks).toBe(0);
    expect(result.updates[0]).toBe(reappliedOnly[0]);
  });

  test('refuses an update that is not V1-encoded', () => {
    const recording = recordDocument();
    recording.write(markPhrase(parse('Alpha beta gamma delta.'), 'beta', OLD_THREAD));

    expect(() =>
      rewriteCommentThreadMarks(
        [Y.encodeStateAsUpdateV2(recording.doc)],
        new Map([[OLD_THREAD, NEW_THREAD]]),
      ),
    ).toThrow(expect.objectContaining({ name: 'NotAV1UpdateError' }));
  });
});

describe('rewriteDocumentLineage', () => {
  const OLD_DOC = '3f6c1d2e-8a4b-4c7d-9e0f-1a2b3c4d5e6f';
  const NEW_DOC = 'doc_01jq3k8x9m2n4p6r7s5t0v1w2z';
  const OTHER_DOC = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

  function stampedUpdate(docId: string, epoch: string): Uint8Array {
    const carrier = new Y.Doc();
    try {
      carrier.clientID = 4_242;
      carrier.getMap('lifecycle').set('epoch', epoch);
      carrier.getMap('lifecycle').set('docId', docId);
      carrier.getText('source').insert(0, `Kept text naming ${docId}.`);
      return Y.encodeStateAsUpdate(carrier);
    } finally {
      carrier.destroy();
    }
  }

  test.each([
    ['its own old id', OLD_DOC, 'epoch-1'],
    ["another document's id and epoch", OTHER_DOC, 'epoch-0'],
  ])(
    'rewrites a stored stamp naming %s to the given lineage in place, keeping every item id and the rest of the update',
    (_label, stampedDoc, stampedEpoch) => {
      const update = stampedUpdate(stampedDoc, stampedEpoch);
      const [rewritten] = rewriteDocumentLineage([update], { docId: NEW_DOC, epoch: 'epoch-1' });
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, rewritten ?? new Uint8Array());

        expect(doc.getMap('lifecycle').toJSON()).toEqual({ docId: NEW_DOC, epoch: 'epoch-1' });
        expect(doc.getText('source').toString()).toBe(`Kept text naming ${stampedDoc}.`);
        expect(Y.decodeStateVector(Y.encodeStateVector(doc))).toEqual(
          Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update)),
        );
      } finally {
        doc.destroy();
      }
    },
  );

  test('returns the same bytes for an update already stamped with the given lineage', () => {
    const update = stampedUpdate(NEW_DOC, 'epoch-1');
    const [same] = rewriteDocumentLineage([update], { docId: NEW_DOC, epoch: 'epoch-1' });
    expect(same).toBe(update);
  });
});

import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { type ObserverDispatchKind, setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function observedDoc(onDispatch?: (doc: Y.Doc, kind: ObserverDispatchKind) => void) {
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  const cleanup = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema,
    ...(onDispatch && { onDispatch: (kind: ObserverDispatchKind) => onDispatch(doc, kind) }),
  });
  return { doc, xmlFragment, ytext, cleanup };
}

function paragraphOf(...runs: string[]): Y.XmlElement {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(
    0,
    runs.map((run) => new Y.XmlText(run)),
  );
  return paragraph;
}

function firstParagraph(xmlFragment: Y.XmlFragment): Y.XmlElement {
  const paragraph = xmlFragment.get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('The fragment holds no paragraph');
  return paragraph;
}

function paragraphRuns(xmlFragment: Y.XmlFragment): string[] {
  return firstParagraph(xmlFragment)
    .toArray()
    .map((run) => run.toString());
}

describe('Server Observer A over adjacent text runs the server authored', () => {
  test('a paragraph of two server-authored text runs settles to one copy of each', () => {
    const { doc, xmlFragment, ytext, cleanup } = observedDoc();

    doc.transact(() => {
      xmlFragment.insert(0, [
        paragraphOf('Held by a full disk. ', 'Typed while the save is held.'),
      ]);
    });

    expect(ytext.toString()).toBe('Held by a full disk. Typed while the save is held.\n');
    expect(paragraphRuns(xmlFragment)).toEqual([
      'Held by a full disk. Typed while the save is held.',
    ]);
    cleanup();
  });

  test('a run the server appends beside an existing one settles to one copy of each', () => {
    const { doc, xmlFragment, ytext, cleanup } = observedDoc();
    doc.transact(() => {
      xmlFragment.insert(0, [paragraphOf('Held by a full disk. ')]);
    });

    doc.transact(() => {
      firstParagraph(xmlFragment).insert(1, [new Y.XmlText('Typed while the save is held.')]);
    });

    expect(ytext.toString()).toBe('Held by a full disk. Typed while the save is held.\n');
    expect(paragraphRuns(xmlFragment)).toEqual([
      'Held by a full disk. Typed while the save is held.',
    ]);
    cleanup();
  });

  test('a fragment write committed while a drain runs is drained after that drain, not inside it', () => {
    let writing = false;
    let wrote = false;
    let dispatchesDuringWrite = 0;
    const dispatchesAfterWrite: ObserverDispatchKind[] = [];
    const { doc, xmlFragment, ytext, cleanup } = observedDoc((observed, kind) => {
      if (writing) dispatchesDuringWrite += 1;
      else if (wrote) dispatchesAfterWrite.push(kind);
      if (kind !== 'a' || wrote) return;
      wrote = true;
      writing = true;
      observed.transact(() => {
        const fragment = observed.getXmlFragment('default');
        fragment.insert(fragment.length, [paragraphOf('Second.')]);
      });
      writing = false;
    });

    doc.transact(() => {
      xmlFragment.insert(0, [paragraphOf('First.')]);
    });

    expect(wrote).toBe(true);
    expect(dispatchesDuringWrite).toBe(0);
    expect(dispatchesAfterWrite).toContain('a');
    expect(ytext.toString()).toBe('First.\n\nSecond.\n');
    cleanup();
  });
});

describe("y-tiptap's join of adjacent text runs", () => {
  test('moves a server-authored run into its left neighbour in one transaction', () => {
    const doc = new Y.Doc();
    const xmlFragment = doc.getXmlFragment('default');
    doc.transact(() => {
      xmlFragment.insert(0, [
        paragraphOf('Held by a full disk. ', 'Typed while the save is held.'),
      ]);
    });
    const paragraphAfterEachTransaction: string[][] = [];
    doc.on('afterTransaction', () => {
      paragraphAfterEachTransaction.push(paragraphRuns(xmlFragment));
    });

    yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);

    expect(paragraphAfterEachTransaction).toEqual([
      ['Held by a full disk. Typed while the save is held.'],
    ]);
  });
});

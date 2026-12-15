import { expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  readStoredDocumentCopies,
  type StoredCopiesPage,
  type StoredUpdates,
} from './stored-document-copies';

function block(name: string, text: string): Y.XmlElement {
  const element = new Y.XmlElement(name);
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

function syncedCopy(title: string, line: string): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getText('source').insert(0, `# ${title}\n\n${line}\n`);
    doc.getXmlFragment('default').insert(0, [block('heading', title), block('paragraph', line)]);
  });
  return doc;
}

function storedAfter(name: string, doc: Y.Doc, edit: (doc: Y.Doc) => void): StoredUpdates {
  const updates = [Array.from(Y.encodeStateAsUpdate(doc))];
  const store = (update: Uint8Array) => updates.push(Array.from(update));
  doc.on('update', store);
  edit(doc);
  doc.off('update', store);
  return { name, updates };
}

function pageHolding(stored: readonly StoredUpdates[]): StoredCopiesPage {
  return { evaluate: async () => stored };
}

test('an edit held only by the editor document, where rich-editor typing waits until a server copies it into the source, is read in editorText and not in sourceText', async () => {
  const doc = syncedCopy('Notes', 'first line');
  const stored = storedAfter('copy-of-notes', doc, (edited) => {
    const fragment = edited.getXmlFragment('default');
    fragment.insert(fragment.length, [block('paragraph', 'typed while the Cloud was cut')]);
  });

  const [copy] = await readStoredDocumentCopies(pageHolding([stored]));

  expect(copy).toEqual({
    name: 'copy-of-notes',
    editorText: 'Notes\nfirst line\ntyped while the Cloud was cut',
    sourceText: '# Notes\n\nfirst line\n',
  });
});

test('each copy is read under its own name from all of its stored updates, and an edit to the source text alone is read in sourceText', async () => {
  const first = storedAfter('first-copy', syncedCopy('First', 'one'), (edited) => {
    const fragment = edited.getXmlFragment('default');
    fragment.insert(fragment.length, [block('paragraph', 'first marker')]);
  });
  const second = storedAfter('second-copy', syncedCopy('Second', 'two'), (edited) => {
    const source = edited.getText('source');
    source.insert(source.length, 'second marker\n');
  });

  const copies = await readStoredDocumentCopies(pageHolding([first, second]));

  expect(
    copies.map(({ name, editorText, sourceText }) => ({
      name,
      editorHolds: ['first marker', 'second marker'].filter((marker) =>
        editorText.includes(marker),
      ),
      sourceHolds: ['first marker', 'second marker'].filter((marker) =>
        sourceText.includes(marker),
      ),
    })),
  ).toEqual([
    { name: 'first-copy', editorHolds: ['first marker'], sourceHolds: [] },
    { name: 'second-copy', editorHolds: [], sourceHolds: ['second marker'] },
  ]);
});

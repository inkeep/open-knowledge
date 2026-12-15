import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { docStateDifference } from './doc-state.ts';

const docs: Y.Doc[] = [];

afterEach(() => {
  for (const doc of docs.splice(0)) doc.destroy();
});

function docOf(client: number, edit: (doc: Y.Doc) => void): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = client;
  edit(doc);
  docs.push(doc);
  return doc;
}

function restored(from: Y.Doc): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(from));
  docs.push(doc);
  return doc;
}

test('a document restored from its own state has no difference, including roots whose entries were all removed', () => {
  const source = docOf(1, (doc) => {
    doc.getText('source').insert(0, 'hello world');
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('hi')]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    doc.getMap('agent-flash').set('flash', { at: 1 });
    doc.getMap('agent-flash').delete('flash');
    doc.getText('source').delete(0, 6);
  });

  expect(docStateDifference(source, restored(source))).toBeNull();
});

test('a document missing an update differs in its state vector', () => {
  const source = docOf(1, (doc) => doc.getText('source').insert(0, 'abc'));
  const behind = restored(source);
  source.getText('source').insert(3, 'd');

  expect(docStateDifference(source, behind)).toBe('state-vector');
});

test('a document missing a deletion differs in its delete set', () => {
  const kept = docOf(1, (doc) => doc.getText('source').insert(0, 'abc'));
  const deleted = docOf(1, (doc) => {
    doc.getText('source').insert(0, 'abc');
    doc.getText('source').delete(1, 1);
  });

  expect(docStateDifference(deleted, kept)).toBe('delete-set');
});

test('documents with the same ids but different text differ in their content', () => {
  const left = docOf(1, (doc) => doc.getText('source').insert(0, 'abc'));
  const right = docOf(1, (doc) => doc.getText('source').insert(0, 'xyz'));

  expect(docStateDifference(left, right)).toBe('content');
});

test('documents with the same ids but different map values differ in their content', () => {
  const left = docOf(1, (doc) => doc.getMap('agent-effects').set('last', 'write'));
  const right = docOf(1, (doc) => doc.getMap('agent-effects').set('last', 'undo'));

  expect(docStateDifference(left, right)).toBe('content');
});

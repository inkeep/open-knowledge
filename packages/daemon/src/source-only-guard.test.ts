import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { guardDocMutations, SourceOnlyViolationError } from './source-only-guard.ts';

describe('guardDocMutations', () => {
  test('mutating the XmlFragment throws and applies nothing to the underlying doc', () => {
    const doc = new Y.Doc();
    const guarded = guardDocMutations(doc);

    expect(() => guarded.getXmlFragment('default').insert(0, [new Y.XmlText('x')])).toThrow(
      SourceOnlyViolationError,
    );
    expect(doc.getXmlFragment('default').length).toBe(0);
  });

  test('mutating a Y.Map throws', () => {
    const doc = new Y.Doc();
    const guarded = guardDocMutations(doc);

    expect(() => guarded.getMap('metadata').set('k', 'v')).toThrow(SourceOnlyViolationError);
    expect(doc.getMap('metadata').size).toBe(0);
  });

  test('mutating a Y.Array throws', () => {
    const doc = new Y.Doc();
    const guarded = guardDocMutations(doc);

    expect(() => guarded.getArray('items').push([1])).toThrow(SourceOnlyViolationError);
    expect(doc.getArray('items').length).toBe(0);
  });

  test('deleting from a non-source Y.Text throws', () => {
    const doc = new Y.Doc();
    doc.getText('other').insert(0, 'abc');
    const guarded = guardDocMutations(doc);

    expect(() => guarded.getText('other').delete(0, 1)).toThrow(SourceOnlyViolationError);
    expect(doc.getText('other').toString()).toBe('abc');
  });

  test('writing Y.Text(source) succeeds and reaches the underlying doc', () => {
    const doc = new Y.Doc();
    const guarded = guardDocMutations(doc);

    guarded.getText('source').insert(0, 'hello');
    expect(doc.getText('source').toString()).toBe('hello');
  });

  test('reads on a blocked type still delegate to the real type', () => {
    const doc = new Y.Doc();
    doc.getMap('metadata').set('title', 'Doc');
    const guarded = guardDocMutations(doc);

    expect(guarded.getMap('metadata').get('title')).toBe('Doc');
    expect(guarded.getMap('metadata').size).toBe(1);
  });

  test('remote sync applied to the underlying doc still populates blocked types', () => {
    const source = new Y.Doc();
    source.getXmlFragment('default').insert(0, [new Y.XmlText('remote')]);

    const doc = new Y.Doc();
    const guarded = guardDocMutations(doc);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));

    expect(guarded.getXmlFragment('default').length).toBe(1);
    expect(guarded.getXmlFragment('default').toString()).toBe('remote');
  });
});

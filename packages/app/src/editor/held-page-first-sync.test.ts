import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { clientsThatWrote, dropServerBlankBesideHeldText } from './held-page-first-sync';

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  if (text.length > 0) element.insert(0, [new Y.XmlText(text)]);
  return element;
}

function serverPage(...texts: readonly string[]): Uint8Array {
  const server = new Y.Doc();
  server.getXmlFragment('default').push(texts.map(paragraph));
  return Y.encodeStateAsUpdate(server);
}

function heldPage(...texts: readonly string[]): Y.Doc {
  const held = new Y.Doc();
  held.getXmlFragment('default').push(texts.map(paragraph));
  return held;
}

describe('the first sync of a page typed into before the server created it', () => {
  test('drops the blank paragraph the server seeded and keeps the typed text once', () => {
    const held = heldPage('Typed before the page existed');
    const writtenHere = clientsThatWrote(held);
    Y.applyUpdate(held, serverPage(''));
    expect(held.getXmlFragment('default').length).toBe(2);

    expect(dropServerBlankBesideHeldText(held, writtenHere)).toBe(1);

    expect(held.getXmlFragment('default').toJSON()).toBe(
      '<paragraph>Typed before the page existed</paragraph>',
    );
  });

  test('keeps text someone else wrote into the page', () => {
    const held = heldPage('Mine');
    const writtenHere = clientsThatWrote(held);
    Y.applyUpdate(held, serverPage('Theirs'));

    expect(dropServerBlankBesideHeldText(held, writtenHere)).toBe(0);

    expect(held.getXmlFragment('default').length).toBe(2);
  });

  test('keeps the server blank when nothing was written before the create', () => {
    const held = new Y.Doc();
    const writtenHere = clientsThatWrote(held);
    Y.applyUpdate(held, serverPage(''));

    expect(dropServerBlankBesideHeldText(held, writtenHere)).toBe(0);

    expect(held.getXmlFragment('default').toJSON()).toBe('<paragraph></paragraph>');
  });

  test('keeps a blank paragraph written here', () => {
    const held = heldPage('Mine', '');
    const writtenHere = clientsThatWrote(held);
    Y.applyUpdate(held, serverPage(''));

    expect(dropServerBlankBesideHeldText(held, writtenHere)).toBe(1);

    expect(held.getXmlFragment('default').toJSON()).toBe(
      '<paragraph>Mine</paragraph><paragraph></paragraph>',
    );
  });
});
